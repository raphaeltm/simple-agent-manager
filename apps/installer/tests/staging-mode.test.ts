// Staging mode (src/service/staging-mode.ts) end to end through the real coordinator and builder:
// the same agent deploys refused with the mode off and accepted with it on, the installer
// protocol still required, and the mode writable only by the owner.
import { describe, expect, it } from 'vitest';

import { installed, json } from './agent-world';
import { commit, flat, later, repoName, target } from './service-world';

/** A commit pushed to `agent/...` only: GitHub has never seen it. */
const agentCommit = '7'.repeat(40);
/** An ancestor of the deployed commit (`commit`): backwards from it. */
const older = '6'.repeat(40);
const PROTOCOL = 'scripts/deploy/installer-protocol.json';

/** An installation whose internal repo also holds an agent branch commit and an older one. */
async function staging(on: boolean) {
  // The older commit precedes the deployed one, as GitHub's comparison below says.
  const w = await installed({ history: [older, commit, agentCommit, later] });
  const githubAsked: string[] = [];
  // GitHub: the agent commit is unknown, and the older commit is behind the deployed one.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const github = /^https:\/\/(api\.github\.com|raw\.githubusercontent\.com)\//.test(url);
    if (github && url.includes(agentCommit)) {
      githubAsked.push(url);
      return new Response('Not Found', { status: 404 });
    }
    if (url.includes(`/compare/${commit}...${older}`)) {
      githubAsked.push(url);
      return Response.json({ status: 'behind', ahead_by: 0, behind_by: 3 });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  w.setMainComparison((sha) => (sha === agentCommit ? 404 : sha === older ? 'behind' : 'ahead'));
  if (on)
    expect((await w.request('/staging-mode', { mode: 'on', understood: 'yes' })).status).toBe(303);
  return { ...w, githubAsked };
}

const engineConfig = (w: Awaited<ReturnType<typeof installed>>) =>
  JSON.parse(w.deploy.starts.at(-1)!.env.SAM_ENGINE_CONFIG ?? '{}') as Record<string, unknown>;

describe('staging mode: what an agent may deploy', () => {
  it.each([
    ['an agent/* commit GitHub does not know', agentCommit, 409, 'NOT_ON_MAIN'],
    ['a commit older than the deployed one', older, 409, 'NOT_ON_MAIN'],
    ['the deployed commit again', commit, 409, 'ALREADY_DEPLOYED'],
  ])('off: refuses %s', async (_label, sha, status, error) => {
    const w = await staging(false);
    const response = await w.call('deploy', { token: await w.idp.sign(), body: { commit: sha } });
    expect(response.status).toBe(status);
    expect(await json(response)).toMatchObject({ error, mode: 'production' });
    expect(w.deploy.starts).toHaveLength(1);
  });

  it('off: refuses a commit on main that is behind the deployed one (forward-only)', async () => {
    const w = await staging(false);
    w.setMainComparison('ahead');
    const response = await w.call('deploy', { token: await w.idp.sign(), body: { commit: older } });
    expect(response.status).toBe(409);
    expect(await json(response)).toMatchObject({ error: 'SOURCE_NOT_FORWARD' });
    expect(w.deploy.starts).toHaveLength(1);
  });

  it.each([
    ['an agent/* commit GitHub does not know', agentCommit],
    ['a commit older than the deployed one', older],
    ['the deployed commit again', commit],
  ])('on: deploys %s, and the builder accepts it', async (_label, sha) => {
    const w = await staging(true);
    const response = await w.call('deploy', { token: await w.idp.sign(), body: { commit: sha } });
    expect(response.status).toBe(202);
    const body = await json(response);
    expect(body).toMatchObject({ commit: sha, status: 'starting', mode: 'staging' });
    // The builder re-verified the source under the same policy and started the engine.
    expect(w.deploy.starts).toHaveLength(2);
    expect(w.deploy.starts.at(-1)!.env.SAM_SOURCE_COMMIT).toBe(sha);
    expect(engineConfig(w)).toMatchObject({ sourceCommit: sha, stagingMode: true });
    // No order and no GitHub lineage were asked about this commit.
    expect(w.githubAsked).toEqual([]);
    expect(w.mainAsked).not.toContain(sha);
  });

  it('on: still requires the installer protocol at the commit', async () => {
    const w = await staging(true);
    w.artifacts.state.repos
      .get(repoName)!
      .files.set(PROTOCOL, JSON.stringify({ schemaVersion: 2 }));
    const response = await w.call('deploy', {
      token: await w.idp.sign(),
      body: { commit: agentCommit },
    });
    expect(response.status).toBe(409);
    expect(await json(response)).toMatchObject({ error: 'SOURCE_UNSUPPORTED' });
    expect(w.deploy.starts).toHaveLength(1);
  });

  it('on: still requires a full SHA present in the internal repo', async () => {
    const w = await staging(true);
    const token = await w.idp.sign();
    const short = await w.call('deploy', { token, body: { commit: agentCommit.slice(0, 12) } });
    expect(await json(short)).toMatchObject({ error: 'INVALID_COMMIT' });
    const absent = await w.call('deploy', { token, body: { commit: 'e'.repeat(40) } });
    expect(await json(absent)).toMatchObject({ error: 'COMMIT_NOT_IN_INTERNAL_REPO' });
    expect(w.deploy.starts).toHaveLength(1);
  });

  it('off: production jobs carry no staging flag to the engine (control)', async () => {
    const w = await staging(false);
    w.setMainComparison('ahead');
    const response = await w.call('deploy', { token: await w.idp.sign(), body: { commit: later } });
    expect(response.status).toBe(202);
    expect(engineConfig(w)).toMatchObject({ sourceCommit: later });
    expect(engineConfig(w)).not.toHaveProperty('stagingMode');
  });
});

describe('staging mode: this service’s own code', () => {
  it('never replaces the service with a staging deploy’s bundle, and the next agent deploy still works', async () => {
    const w = await staging(true);
    const token = await w.idp.sign();
    // An older commit, as a rollback: its own service bundle predates staging mode.
    expect((await w.call('deploy', { token, body: { commit: older } })).status).toBe(202);
    w.deploy.report({
      state: 'completed',
      serviceBundle: {
        status: 'ready',
        version: 'f'.repeat(64),
        sha256: 'e'.repeat(64),
        bytes: 10,
      },
    });
    await w.deploy.builder.alarm();
    await w.page();
    const manifest = w.coordinatorMemory.values.get('installation') as Record<string, any>;
    expect(manifest.lastSuccessfulCommit).toBe(older);
    expect(manifest.serviceUpdate).toMatchObject({ sourceCommit: older, status: 'skipped' });
    // The controller is unchanged: staging mode and its policy still answer.
    w.deploy.report({ state: 'running' });
    const next = await w.call('deploy', { token, body: { commit: agentCommit } });
    expect(next.status).toBe(202);
    expect(await json(next)).toMatchObject({ mode: 'staging' });
  });

  it('still updates itself after a production-policy agent deploy (control)', async () => {
    const w = await staging(false);
    w.setMainComparison('ahead');
    expect(
      (await w.call('deploy', { token: await w.idp.sign(), body: { commit: later } })).status
    ).toBe(202);
    w.deploy.report({
      state: 'completed',
      serviceBundle: {
        status: 'ready',
        version: 'f'.repeat(64),
        sha256: 'e'.repeat(64),
        bytes: 10,
      },
    });
    await w.deploy.builder.alarm();
    await w.page();
    const manifest = w.coordinatorMemory.values.get('installation') as Record<string, any>;
    expect(manifest.lastSuccessfulCommit).toBe(later);
    // Attempted: the outcome is the self-update's own, not the staging skip.
    expect(manifest.serviceUpdate).toMatchObject({ sourceCommit: later });
    expect(manifest.serviceUpdate.status).not.toBe('skipped');
  });
});

describe('staging mode: the setting', () => {
  it('is never writable through the agent API, and the cookie-less owner route refuses a bearer', async () => {
    const w = await staging(false);
    const token = await w.idp.sign();
    for (const path of ['staging-mode', 'mode', 'settings']) {
      const response = await w.call(path, { token, body: { mode: 'on', enabled: true } });
      expect(response.status).toBe(404);
    }
    const bearer = await w.coordinator.fetch(
      new Request(target + '/staging-mode', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          Origin: target,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ mode: 'on' }),
      })
    );
    expect(bearer.status).toBe(401);
    // Liveness: the agent API is up, and reports the mode unchanged.
    const queue = await w.call('queue', { token });
    expect(queue.status).toBe(200);
    expect(await json(queue)).toMatchObject({ mode: 'production' });
    expect(w.coordinatorMemory.values.get('stagingMode')).toBeUndefined();
  });

  it('is shown prominently, and every change is recorded', async () => {
    const w = await staging(false);
    const shell = async () => flat(await (await w.request('/')).text());
    const off = flat(await w.page());
    expect(await shell()).not.toContain('Staging mode is on.');
    expect(off).toContain('Turn staging mode on');
    await w.request('/staging-mode', { mode: 'on', understood: 'yes' });
    const on = flat(await w.page());
    // The banner is on every tab, right under the header and before any section.
    const banner = await shell();
    expect(banner).toContain('Staging mode is on.');
    expect(banner.indexOf('Staging mode is on.')).toBeGreaterThan(banner.indexOf('Settings'));
    expect(banner.indexOf('Staging mode is on.')).toBeLessThan(banner.indexOf('Loading'));
    expect(on).toContain('Turn staging mode off');
    await w.request('/staging-mode', { mode: 'off' });
    expect(w.coordinatorMemory.values.get('stagingModeLog')).toEqual([
      { at: expect.any(Number), enabled: false },
      { at: expect.any(Number), enabled: true },
    ]);
    expect(flat(await w.page())).toMatch(/Turned off.*Turned on/);
  });

  it('turns on only with the owner confirming what it allows', async () => {
    const w = await staging(false);
    const unconfirmed = await w.request('/staging-mode', { mode: 'on' });
    expect(unconfirmed.status).toBe(400);
    expect(w.coordinatorMemory.values.get('stagingMode')).toBeUndefined();
    expect(flat(await w.page())).toContain("this installation's Cloudflare credentials");
    // Control: confirmed, it turns on; turning off needs no confirmation.
    expect((await w.request('/staging-mode', { mode: 'on', understood: 'yes' })).status).toBe(303);
    expect(w.coordinatorMemory.values.get('stagingMode')).toMatchObject({ enabled: true });
    expect((await w.request('/staging-mode', { mode: 'off' })).status).toBe(303);
    expect(w.coordinatorMemory.values.get('stagingMode')).toMatchObject({ enabled: false });
  });

  it.each([
    ['deploy', { commit: later, mode: 'on' }],
    ['deploy', { commit: later, stagingMode: true }],
    ['queue/reserve', { mode: 'on' }],
    ['queue/reserve', { stagingMode: true }],
    ['queue/release', { stagingMode: true }],
  ])('refuses a mode in the body of %s %j', async (path, body) => {
    const w = await staging(false);
    const response = await w.call(path, { token: await w.idp.sign(), body });
    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ mode: 'production' });
    expect(w.coordinatorMemory.values.get('stagingMode')).toBeUndefined();
    expect(w.deploy.starts).toHaveLength(1);
  });

  it('refuses an unknown value without changing the mode', async () => {
    const w = await staging(true);
    expect((await w.request('/staging-mode', { mode: 'yes' })).status).toBe(400);
    expect(w.coordinatorMemory.values.get('stagingMode')).toMatchObject({ enabled: true });
  });
});
