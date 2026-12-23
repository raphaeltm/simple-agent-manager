// "GitHub history was replaced" (history-replaced.ts): the owner-only way past the forward-only
// order after SAM restarts its git history. Through the real coordinator and builder code; GitHub's
// commit graph answers come from history-replaced-github.ts.
import { describe, expect, it, vi } from 'vitest';

import { validJob } from '../src/service/builder-job-input';
import { githubReads } from '../src/service/github-read';
import { verifySource } from '../src/service/source-policy';
import { installed, json } from './agent-world';
import { githubHistory } from './history-replaced-github';
import { commit, flat, later, world } from './service-world';
import { releaseAt, supportedSourceFetch } from './source-policy-fixture';

const reads = () => githubReads({ GITHUB_READ_BACKOFF_MS: '0' });
const older = 'c'.repeat(40),
  newer = 'd'.repeat(40),
  forked = 'e'.repeat(40);

/** Old history ends at the deployed `commit`; the new root starts at `older`. */
const replaced = (main = later) =>
  githubHistory({ lines: [[commit], [older, later, newer]], main });

function stubGithub(gh: ReturnType<typeof githubHistory>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      return gh.answer(String(input), init) ?? supportedSourceFetch(input, init);
    })
  );
}

describe('the source check across a replaced history', () => {
  it('refuses without the owner’s approval, naming the replaced history', async () => {
    stubGithub(replaced());
    expect(await verifySource(later, commit, [], undefined, false, reads())).toEqual({
      ok: false,
      reason: 'history-replaced',
    });
  });

  it('accepts with the owner’s approval a commit on GitHub main, as a new baseline', async () => {
    stubGithub(replaced());
    expect(await verifySource(later, commit, [], undefined, false, reads(), true)).toEqual({
      ok: true,
      proof: {
        protocolVersion: 1,
        sourceCommit: later,
        previousSourceCommit: commit,
        historyReplaced: true,
      },
    });
  });

  it('refuses, even with approval, a commit that is not on GitHub main', async () => {
    // A fork's or pull request's commit: GitHub knows it, it is not on main's line.
    stubGithub(githubHistory({ lines: [[commit], [older, later], [forked]], main: later }));
    const verified = await verifySource(forked, commit, [], undefined, false, reads(), true);
    expect(verified.ok).toBe(false);
    expect(verified).not.toMatchObject({ reason: 'history-replaced' });
  });

  it('refuses, even with approval, when GitHub does not know the deployed commit', async () => {
    // No archive tag kept the old history: "replaced" cannot be shown, so it fails closed.
    stubGithub(githubHistory({ lines: [[older, later]], main: later }));
    const verified = await verifySource(later, commit, [], undefined, false, reads(), true);
    expect(verified).toEqual({ ok: false, reason: 'unsupported-source' });
  });

  it('keeps an ordinary older commit `not-forward`, approval or not, without the extra reads', async () => {
    const gh = githubHistory({ lines: [[older, commit, later]], main: later });
    stubGithub(gh);
    for (const approved of [false, true])
      expect(await verifySource(older, commit, [], undefined, false, reads(), approved)).toEqual({
        ok: false,
        reason: 'not-forward',
      });
    expect(gh.asked.filter((line) => !line.includes(`compare ${commit}...${older}`))).toEqual([]);
  });

  it('names a GitHub read that failed while checking the replaced history', async () => {
    const gh = replaced();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
        String(input).includes('/commits/')
          ? new Response('', { status: 503 })
          : (gh.answer(String(input), init) ?? supportedSourceFetch(input, init))
      )
    );
    expect(await verifySource(later, commit, [], undefined, false, reads(), true)).toMatchObject({
      ok: false,
      reason: 'source-unavailable',
      failure: { check: 'commit', cause: 'server-error' },
    });
  });

  it('builder input: carries the approval only with a predecessor to cross from', () => {
    const base = {
      jobId: 'f'.repeat(32),
      sourceCommit: later,
      environment: 'production',
      accountId: 'c'.repeat(32),
      zoneId: 'd'.repeat(32),
      zoneName: 'example.com',
      baseDomain: 'sam.example.com',
      prefix: 's012345',
      ownerEmail: 'owner@example.com',
      workersDev: { action: 'preserve', subdomain: 'account' },
    };
    expect(
      validJob({ ...base, previousSourceCommit: commit, historyReplaced: true }, 'c'.repeat(32))
    ).toMatchObject({ historyReplaced: true, previousSourceCommit: commit });
    expect(validJob({ ...base, historyReplaced: true }, 'c'.repeat(32))).toBeNull();
    expect(
      validJob({ ...base, previousSourceCommit: commit, historyReplaced: 'yes' }, 'c'.repeat(32))
    ).toBeNull();
  });
});

/** An installation whose first deploy (of `commit`) completed, then GitHub replaced history. */
async function installedThenReplaced(release: { current: string }, history = replaced()) {
  const w = await world({
    fetch: (url, init) => releaseAt(url, release.current) ?? history.answer(url, init),
  });
  expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
  w.deploy.report({ state: 'completed' });
  await w.deploy.builder.alarm();
  await w.page();
  // Later container runs keep running until a test reports otherwise.
  w.deploy.report({ state: 'running' });
  return w;
}
const manifest = (w: Awaited<ReturnType<typeof world>>) =>
  w.coordinatorMemory.values.get('installation') as Record<string, unknown>;
const engineConfig = (w: Awaited<ReturnType<typeof world>>) =>
  JSON.parse(w.deploy.starts.at(-1)!.env.SAM_ENGINE_CONFIG!) as Record<string, unknown>;

describe('the owner’s update across a replaced history', () => {
  it('explains it, takes one approval, audits it, and resumes the forward-only order after', async () => {
    const release = { current: later };
    const w = await installedThenReplaced(release);
    expect(w.deploy.starts).toHaveLength(1);

    const preview = await w.request('/update-preview', {});
    const text = await preview.text();
    expect(flat(text)).toContain('GitHub history was replaced');
    expect(flat(text)).toContain('Agents can never approve this');
    const approval = /name="approval" value="([a-f0-9]{64})"/.exec(text)![1]!;
    // A wrong approval starts nothing.
    expect((await w.request('/update', { approval: 'wrong' })).status).toBe(409);
    expect(w.deploy.starts).toHaveLength(1);

    expect((await w.request('/update', { approval })).status).toBe(303);
    expect(w.deploy.starts).toHaveLength(2);
    // The builder re-verified it (its own check) and the engine got the job.
    expect(engineConfig(w)).toMatchObject({
      sourceCommit: later,
      previousSourceCommit: commit,
      historyReplaced: true,
    });
    const audit = (w.coordinatorMemory.values.get('agentAudit') ?? []) as Record<string, unknown>[];
    expect(audit[0]).toMatchObject({
      actor: 'owner',
      action: 'history-replaced-approved',
      commit: later,
      previousCommit: commit,
    });
    expect(flat(await w.page())).toContain(
      'Owner approved an update across replaced GitHub history'
    );
    // The approval is used once.
    expect((await w.request('/update', { approval })).status).toBe(409);

    w.deploy.report({ state: 'completed' });
    await w.deploy.builder.alarm();
    await w.page();
    expect(manifest(w).lastSuccessfulCommit).toBe(later);

    // The new baseline: an older release of the new history is never offered (the installation
    // is ahead of it, so the page says so)...
    release.current = older;
    const behind = flat(await (await w.request('/update-preview', {})).text());
    expect(behind).toContain('You are ahead of Daily');
    expect(behind).not.toContain('name="approval"');
    expect(behind).not.toContain('GitHub history was replaced');
    // ...and a newer one is an ordinary update again.
    release.current = newer;
    const ahead = flat(await (await w.request('/update-preview', {})).text());
    expect(ahead).toContain('Review your update');
    expect(ahead).not.toContain('GitHub history was replaced');
    const next = /name="approval" value="([a-f0-9]{64})"/.exec(
      await (await w.request('/update-preview', {})).text()
    )![1]!;
    expect((await w.request('/update', { approval: next })).status).toBe(303);
    expect(engineConfig(w)).toMatchObject({ sourceCommit: newer, previousSourceCommit: later });
    expect(engineConfig(w)).not.toHaveProperty('historyReplaced');
  });

  it('is refused without the approval: an ordinary approval does not cross it', async () => {
    const release = { current: later };
    const w = await installedThenReplaced(release);
    await w.request('/update-preview', {});
    // An approval recorded as an ordinary update (no replaced-history consent) for the same commit.
    const m = manifest(w);
    const pending = m.pendingUpdate as Record<string, unknown>;
    delete pending.historyReplacedFrom;
    const approval = 'a'.repeat(64);
    const { hash } = await import('../src/service/html');
    pending.approvalHash = await hash(approval);
    w.coordinatorMemory.values.set('installation', m);
    const refused = await w.request('/update', { approval });
    expect(refused.status).toBe(409);
    expect(flat(await refused.text())).toContain('GitHub history was replaced since you reviewed');
    expect(w.deploy.starts).toHaveLength(1);
  });

  it('starts nothing when the approval cannot be written to the audit log', async () => {
    const w = await installedThenReplaced({ current: later });
    const text = await (await w.request('/update-preview', {})).text();
    const approval = /name="approval" value="([a-f0-9]{64})"/.exec(text)![1]!;
    const put = w.coordinatorMemory.storage.put;
    w.coordinatorMemory.storage.put = async (key: string, value: unknown) => {
      if (key === 'agentAudit') throw new Error('storage unavailable');
      return put(key, value);
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await w.request('/update', { approval });
    expect(response.status).toBe(503);
    expect(flat(await response.text())).toContain('Approval not recorded');
    expect(w.deploy.starts).toHaveLength(1);
    expect(manifest(w).lastSuccessfulCommit).toBe(commit);
  });

  it('under staging mode, an approved crossing is an ordinary staging job and stays resumable', async () => {
    const w = await installedThenReplaced({ current: later });
    expect((await w.request('/staging-mode', { mode: 'on', understood: 'yes' })).status).toBe(303);
    // The owner's update still uses the forward-only order, so the crossing is still asked for.
    const text = await (await w.request('/update-preview', {})).text();
    expect(flat(text)).toContain('GitHub history was replaced');
    const approval = /name="approval" value="([a-f0-9]{64})"/.exec(text)![1]!;
    expect((await w.request('/update', { approval })).status).toBe(303);
    expect(engineConfig(w)).toMatchObject({ sourceCommit: later, stagingMode: true });
    expect(engineConfig(w)).not.toHaveProperty('historyReplaced');
    // The job fails; its checkpointed proof still matches its config, so it resumes.
    w.deploy.report({ state: 'failed', failure: { step: 'bootstrap', code: 1 } });
    await w.deploy.builder.alarm();
    await w.page();
    await w.request('/resume', { go: '1' });
    expect(w.deploy.starts).toHaveLength(3);
    expect(engineConfig(w)).toMatchObject({ sourceCommit: later, stagingMode: true });
  });

  it('offers no approval for a release that is not on GitHub main', async () => {
    const release = { current: forked };
    const w = await installedThenReplaced(
      release,
      githubHistory({ lines: [[commit], [older, later], [forked]], main: later })
    );
    const preview = await w.request('/update-preview', {});
    const text = flat(await preview.text());
    expect(preview.status).toBe(409);
    expect(text).toContain('Update unavailable');
    expect(text).not.toContain('GitHub history was replaced');
    expect(manifest(w).pendingUpdate).toBeUndefined();
  });
});

describe('agents and a replaced history', () => {
  it('refuses an agent deploy of a GitHub-main commit across it, and starts nothing', async () => {
    // The internal repo holds both lines; neither reaches the other. Its fake is one linear
    // log, so its `main` is the deployed commit here: the check that the internal main follows
    // GitHub main is answered as after the sync refilled it (sync-supervisor.ts).
    const w = await installed({ history: [later, commit] });
    const gh = replaced();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes(`/compare/${commit}...main?`)
        ? Response.json({ status: 'identical' })
        : (gh.answer(String(input), init) ?? realFetch(input, init))) as typeof fetch;
    const response = await w.call('deploy', { token: await w.idp.sign(), body: { commit: later } });
    expect(response.status).toBe(409);
    expect(await json(response)).toMatchObject({ error: 'HISTORY_REPLACED' });
    // It went through the replaced-history check, which needs no approval to refuse.
    expect(gh.asked).toContain(`HEAD compare ${commit}...${later}`);
    expect(w.deploy.starts).toHaveLength(1);
    expect(w.audit()[0]).toMatchObject({
      action: 'deploy',
      result: 'refused',
      reason: 'HISTORY_REPLACED',
    });
    expect(manifest(w).lastSuccessfulCommit).toBe(commit);
  });
});
