// Release channels (release-channels.ts): which release "Check for an update" offers, and that
// every channel keeps the forward-only, protocol and approval checks. The update-flow cases run
// through the real coordinator and builder; GitHub's commit graph comes from
// history-replaced-github.ts and its ref listing from source-policy-fixture.ts, which filters by
// the request's ref-prefix the way git does.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { githubReads, ReadFailure } from '../src/service/github-read';
import {
  DAILY_TAG,
  EDGE_REF,
  installedAhead,
  latestOnChannel,
  parseLsRefs,
  pickRelease,
  VERSION_TAG,
} from '../src/service/release-channels';
import { githubHistory } from './history-replaced-github';
import { commit, flat, world } from './service-world';
import { lsRefsResponse, supportedProtocol } from './source-policy-fixture';

const reads = () => githubReads({ GITHUB_READ_BACKOFF_MS: '0' });
const encode = (text: string) => new TextEncoder().encode(text);

/**
 * The Daily regex exactly as installation services deployed before channels shipped it
 * (github-read.ts RELEASE_TAG at e9a94d49d). Frozen here: those services keep reading with it.
 */
const DEPLOYED_DAILY_TAG = /^refs\/tags\/(v(\d{4})\.(\d{2})\.(\d{2})(?:\.(\d{1,4}))?)$/;

describe('ref names: deployed services keep following Daily', () => {
  it('keeps the Daily regex byte for byte', () => {
    expect(DAILY_TAG.source).toBe(DEPLOYED_DAILY_TAG.source);
    expect(DAILY_TAG.flags).toBe(DEPLOYED_DAILY_TAG.flags);
  });

  const daily = ['v2026.12.22', 'v2026.12.22.1', 'v2027.01.01.10', 'v2099.12.31.9999'];
  // Every version the cut-version workflow accepts: a major of 0-999, minor and patch 0-999.
  const versions = ['v0.0.0', 'v0.1.0', 'v1.2.3', 'v9.99.999', 'v10.0.0', 'v999.999.999'];

  it('never lets a version tag or the Edge ref match the Daily regex, old or new', () => {
    for (const version of versions) {
      expect(VERSION_TAG.test('refs/tags/' + version), version).toBe(true);
      expect(DEPLOYED_DAILY_TAG.test('refs/tags/' + version), version).toBe(false);
      expect(DAILY_TAG.test('refs/tags/' + version), version).toBe(false);
    }
    expect(DEPLOYED_DAILY_TAG.test(EDGE_REF)).toBe(false);
    expect(VERSION_TAG.test(EDGE_REF)).toBe(false);
    // Exhaustive over the shapes that could collide: every major the regex admits.
    for (let major = 0; major < 1000; major++)
      expect(DEPLOYED_DAILY_TAG.test(`refs/tags/v${major}.12.22`)).toBe(false);
  });

  it('never lets a Daily tag match the version regex', () => {
    for (const tag of daily) {
      expect(DAILY_TAG.test('refs/tags/' + tag), tag).toBe(true);
      expect(VERSION_TAG.test('refs/tags/' + tag), tag).toBe(false);
    }
  });

  it('refuses version-like names that are not versions', () => {
    for (const name of [
      'v1.2',
      'v01.2.3',
      'v1.02.3',
      'v1000.0.0',
      'v1.2.3-rc.1',
      '1.2.3',
      'v1.2.3.4',
    ])
      expect(VERSION_TAG.test('refs/tags/' + name), name).toBe(false);
  });
});

describe('the newest release on a channel, over git smart-HTTP', () => {
  type Seen = { url: string; init?: RequestInit };
  let seen: Seen[];
  const refs = {
    'v2026.09.21': '1'.repeat(40),
    'v2026.12.11': '2'.repeat(40),
    'v2026.12.11.2': '3'.repeat(40),
    'v2026.12.11.10': '4'.repeat(40),
    'v2026.12.10': '5'.repeat(40),
    // Not releases of any channel: never chosen, however they sort.
    'vendor-snapshot': '6'.repeat(40),
    'v2099.01.01-rc': '7'.repeat(40),
    'v1.9.3': '8'.repeat(40),
    'v1.10.0': '9'.repeat(40),
    'v1.2': 'a'.repeat(40),
    [EDGE_REF]: 'e'.repeat(40),
    'refs/heads/main': 'f'.repeat(40),
  };
  beforeEach(() => {
    seen = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        seen.push({ url: String(input), init });
        return lsRefsResponse(refs, init);
      })
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('Daily: asks for refs/tags/v as deployed services do, picks the newest suffix', async () => {
    await expect(latestOnChannel(reads(), 'daily')).resolves.toEqual({
      channel: 'daily',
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
    expect(String(seen[0]!.init!.body)).toContain('ref-prefix refs/tags/v\n');
    // No REST call, and no token to github.com.
    expect(headers.Authorization).toBeUndefined();
  });

  it('Versioned: numeric order (v1.10.0 after v1.9.3), Daily tags ignored', async () => {
    await expect(latestOnChannel(reads(), 'versioned')).resolves.toEqual({
      channel: 'versioned',
      tag: 'v1.10.0',
      commit: '9'.repeat(40),
    });
  });

  it('Edge: asks for the edge branch only and takes its commit', async () => {
    await expect(latestOnChannel(reads(), 'edge')).resolves.toEqual({
      channel: 'edge',
      tag: 'edge',
      commit: 'e'.repeat(40),
    });
    expect(String(seen[0]!.init!.body)).toContain('ref-prefix refs/heads/edge\n');
    expect(String(seen[0]!.init!.body)).not.toContain('refs/tags');
  });

  it('answers undefined for a channel with no release', () => {
    const tagsOnly = new Map([['refs/tags/v2026.12.11', '2'.repeat(40)]]);
    expect(pickRelease(tagsOnly, 'edge')).toBeUndefined();
    expect(pickRelease(tagsOnly, 'versioned')).toBeUndefined();
    expect(pickRelease(new Map(), 'daily')).toBeUndefined();
    expect(pickRelease(tagsOnly, 'daily')).toMatchObject({ tag: 'v2026.12.11' });
  });

  it('reads packet lengths as bytes: a non-ASCII ref before a release does not break the list', () => {
    const pkt = (line: string) =>
      (encode(line).byteLength + 4).toString(16).padStart(4, '0') + line;
    const parsed = parseLsRefs(
      encode(
        pkt(`${'6'.repeat(40)} refs/tags/vendor-café\n`) +
          pkt(`${'8'.repeat(40)} refs/tags/v2026.12.13\n`) +
          '0000'
      )
    );
    expect(pickRelease(parsed, 'daily')).toMatchObject({ commit: '8'.repeat(40) });
  });

  it('uses the peeled commit of an annotated tag and the object of a lightweight one', () => {
    const pkt = (line: string) => (line.length + 4).toString(16).padStart(4, '0') + line;
    const parsed = parseLsRefs(
      encode(
        pkt(`${'a'.repeat(40)} refs/tags/v2026.12.12 peeled:${'b'.repeat(40)}\n`) +
          pkt(`${'c'.repeat(40)} refs/tags/v2026.12.13\n`) +
          '0000'
      )
    );
    expect(parsed.get('refs/tags/v2026.12.12')).toBe('b'.repeat(40));
    expect(parsed.get('refs/tags/v2026.12.13')).toBe('c'.repeat(40));
  });

  it('refuses a malformed or truncated answer', () => {
    expect(() => parseLsRefs(encode('zzzz'))).toThrow(ReadFailure);
    expect(() => parseLsRefs(encode('00ff' + 'x'.repeat(10)))).toThrow(ReadFailure);
  });
});

describe('whether the installation is ahead of a channel', () => {
  afterEach(() => vi.unstubAllGlobals());
  const answering = (reply: () => Response) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply())
    );

  it('is true only when the release is a strict ancestor of the installed commit', async () => {
    const gh = githubHistory({
      lines: [['1'.repeat(40), '2'.repeat(40)], ['3'.repeat(40)]],
      main: '2'.repeat(40),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => gh.answer(url, init)!)
    );
    expect(await installedAhead('1'.repeat(40), '2'.repeat(40), reads())).toBe(true);
    expect(await installedAhead('2'.repeat(40), '1'.repeat(40), reads())).toBe(false);
    expect(await installedAhead('2'.repeat(40), '2'.repeat(40), reads())).toBe(false);
    // Unrelated histories: GitHub answers 404.
    expect(await installedAhead('3'.repeat(40), '2'.repeat(40), reads())).toBe(false);
  });

  it('answers false, never an update, when GitHub fails or answers diverged', async () => {
    answering(() => Response.json({ status: 'diverged', ahead_by: 2, behind_by: 1 }));
    expect(await installedAhead('1'.repeat(40), '2'.repeat(40), reads())).toBe(false);
    answering(() => new Response('busy', { status: 503 }));
    expect(await installedAhead('1'.repeat(40), '2'.repeat(40), reads())).toBe(false);
  });
});

// --- The owner's update, per channel, through the real coordinator and builder ---

const versioned = '1'.repeat(40),
  daily = '2'.repeat(40),
  edge = '3'.repeat(40),
  edgeNext = '4'.repeat(40);

/**
 * One history: an old version, the deployed `commit`, a Daily release, then Edge builds. The
 * release refs are mutable so a test can publish new ones.
 */
async function installed(
  refs: Record<string, string> = {
    'v0.9.0': versioned,
    'v2026.12.21': commit,
    'v2026.12.22': daily,
    [EDGE_REF]: edge,
  },
  unsupported: string[] = [],
  otherLines: string[][] = []
) {
  const history = githubHistory({
    lines: [[versioned, commit, daily, edge, edgeNext], ...otherLines],
    main: edgeNext,
  });
  const listings: string[] = [];
  const w = await world({
    fetch: (url, init) => {
      if (url.endsWith('.git/git-upload-pack')) {
        listings.push(String(init?.body));
        return lsRefsResponse(refs, init);
      }
      // A release whose installer protocol this service does not support.
      if (
        unsupported.some((sha) => url.includes('/' + sha + '/')) &&
        url.endsWith('installer-protocol.json')
      )
        return Response.json({ ...supportedProtocol, protocolVersion: 999 });
      return history.answer(url, init);
    },
  });
  expect((await w.request('/deploy', { confirmed: 'yes' })).status).toBe(303);
  w.deploy.report({ state: 'completed' });
  await w.deploy.builder.alarm();
  await w.page();
  w.deploy.report({ state: 'running' });
  return { w, refs, listings };
}
type Installed = Awaited<ReturnType<typeof installed>>;
const manifest = (w: Installed['w']) =>
  w.coordinatorMemory.values.get('installation') as Record<string, unknown>;
const engineConfig = (w: Installed['w']) =>
  JSON.parse(w.deploy.starts.at(-1)!.env.SAM_ENGINE_CONFIG!) as Record<string, unknown>;
const preview = async (w: Installed['w']) => {
  const text = await (await w.request('/update-preview', {})).text();
  return {
    text,
    flat: flat(text),
    approval: /name="approval" value="([a-f0-9]{64})"/.exec(text)?.[1],
  };
};
/** Approves the previewed update and lets its build finish. */
async function approveAndFinish(w: Installed['w'], approval: string) {
  expect((await w.request('/update', { approval })).status).toBe(303);
  w.deploy.report({ state: 'completed' });
  await w.deploy.builder.alarm();
  await w.page();
  w.deploy.report({ state: 'running' });
}

describe('the owner’s update on each channel', () => {
  it('follows Daily by default, exactly as before channels existed', async () => {
    const { w, listings } = await installed();
    expect(w.coordinatorMemory.values.has('updateChannel')).toBe(false);
    const shown = await preview(w);
    expect(shown.flat).toContain('Release v2026.12.22 on the Daily channel');
    expect(shown.text).toContain(daily);
    expect(listings.at(-1)).toContain('ref-prefix refs/tags/v\n');
    // The dashboard names the channel and the Settings control has Daily selected.
    const page = await w.page();
    expect(flat(page)).toContain('Daily channel');
    expect(page).toMatch(/value="daily" checked/);
    await approveAndFinish(w, shown.approval!);
    expect(manifest(w).lastSuccessfulCommit).toBe(daily);
  });

  it('opts in to Edge, updates forward with approval, then a slower channel never goes back', async () => {
    const { w, refs } = await installed();
    expect(await w.request('/update-channel', { channel: 'edge' })).toMatchObject({ status: 303 });
    expect(flat(await w.page())).toContain('Edge channel');

    const toEdge = await preview(w);
    expect(toEdge.flat).toContain('Edge build on the Edge channel');
    expect(toEdge.text).toContain(edge);
    await approveAndFinish(w, toEdge.approval!);
    expect(engineConfig(w)).toMatchObject({ sourceCommit: edge, previousSourceCommit: commit });
    expect(manifest(w).lastSuccessfulCommit).toBe(edge);

    // Back to Daily: its newest release is older than the installation.
    const starts = w.deploy.starts.length;
    expect(await w.request('/update-channel', { channel: 'daily' })).toMatchObject({ status: 303 });
    const behind = await preview(w);
    expect(behind.flat).toContain('You are ahead of Daily');
    expect(behind.flat).toContain('next Daily release that contains your current version');
    expect(behind.approval).toBeUndefined();
    // Versioned is further behind still: the same answer, nothing offered.
    await w.request('/update-channel', { channel: 'versioned' });
    expect((await preview(w)).flat).toContain('You are ahead of Versioned');
    expect(w.deploy.starts).toHaveLength(starts);

    // The next Daily release that contains the installed version is offered as usual.
    await w.request('/update-channel', { channel: 'daily' });
    refs['v2026.12.23'] = edgeNext;
    const caughtUp = await preview(w);
    expect(caughtUp.flat).toContain('Release v2026.12.23 on the Daily channel');
    await approveAndFinish(w, caughtUp.approval!);
    expect(engineConfig(w)).toMatchObject({ sourceCommit: edgeNext, previousSourceCommit: edge });
  });

  it('keeps the protocol check on every channel', async () => {
    const { w } = await installed(undefined, [edge]);
    await w.request('/update-channel', { channel: 'edge' });
    const shown = await preview(w);
    expect(shown.flat).toContain('does not support this installer protocol');
    expect(shown.approval).toBeUndefined();
  });

  it('offers an Edge or Versioned commit only when it is on GitHub main', async () => {
    // A fork's (or unmerged pull request's) commit pushed as `edge` or a version tag: GitHub
    // knows it, but it is not on main's line.
    const forked = '5'.repeat(40);
    const { w } = await installed({ 'v1.0.0': forked, [EDGE_REF]: forked }, [], [[forked]]);
    for (const channel of ['edge', 'versioned']) {
      await w.request('/update-channel', { channel });
      const shown = await preview(w);
      expect(shown.flat).toContain("is not on SAM's main branch");
      expect(shown.approval).toBeUndefined();
    }
    // Daily keeps today's behaviour: no extra check.
    expect(w.deploy.starts).toHaveLength(1);
  });

  it('says when a channel has no release yet, and changes nothing', async () => {
    const { w } = await installed({ 'v2026.12.22': daily });
    await w.request('/update-channel', { channel: 'versioned' });
    expect((await preview(w)).flat).toContain('No Versioned release yet');
    await w.request('/update-channel', { channel: 'edge' });
    expect((await preview(w)).flat).toContain('No Edge release yet');
    expect(manifest(w).pendingUpdate).toBeUndefined();
    expect(w.deploy.starts).toHaveLength(1);
  });

  it('refuses an unknown channel and drops an approval reviewed on the old channel', async () => {
    const { w } = await installed();
    expect((await w.request('/update-channel', { channel: 'nightly' })).status).toBe(400);
    expect(w.coordinatorMemory.values.has('updateChannel')).toBe(false);

    const reviewed = await preview(w);
    expect(reviewed.approval).toBeDefined();
    await w.request('/update-channel', { channel: 'edge' });
    expect(manifest(w).pendingUpdate).toBeUndefined();
    expect((await w.request('/update', { approval: reviewed.approval! })).status).toBe(409);
    expect(w.deploy.starts).toHaveLength(1);
    // Saving the channel already in use keeps a fresh review.
    const again = await preview(w);
    await w.request('/update-channel', { channel: 'edge' });
    expect((await w.request('/update', { approval: again.approval! })).status).toBe(303);
  });
});
