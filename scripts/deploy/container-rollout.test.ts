import { describe, expect, it, vi } from 'vitest';

import {
  createRolloutApi,
  parseSnapshot,
  readRolloutTiming,
  type Rollout,
  type RolloutApi,
  snapshotApplications,
  waitForContainerRollouts,
} from './container-rollout';
import { containerApplicationNames } from './wait-container-rollout';

const before = [
  {
    name: 'api-agent-staging',
    applicationId: 'app',
    version: 4,
    rollouts: [{ id: 'old', target_version: 4 }],
  },
];
function rollout(status = 'completed', id = 'new', target_version = 5): Rollout {
  return { id, status, target_version, steps: [{ status, step_size: { percentage: 100 } }] };
}
function harness(initial = rollout()) {
  let time = 0;
  let current = initial;
  let activeVersion = initial.status === 'completed' ? initial.target_version : 4;
  const api: RolloutApi = {
    applications: vi.fn(async () => [{ id: 'app', name: before[0].name, version: activeVersion }]),
    rollouts: vi.fn(async () =>
      current.id === 'old' ? [current] : [current, rollout('completed', 'old', 4)]
    ),
  };
  const options = {
    timeoutMs: 100,
    pollIntervalMs: 10,
    retryInitialMs: 10,
    retryMaxMs: 40,
    now: () => time,
    sleep: vi.fn(async (ms: number) => {
      time += ms;
    }),
    log: vi.fn(),
  };
  return {
    api,
    options,
    set: (r: Rollout, version = r.target_version) => {
      current = r;
      activeVersion = version;
    },
  };
}
describe('container rollout deploy gate', () => {
  it('waits past old completed rollout until new target reaches100%', async () => {
    const h = harness(rollout('progressing'));
    h.options.sleep.mockImplementationOnce(async () => {
      h.set(rollout());
    });
    await waitForContainerRollouts(h.api, before, h.options);
    expect(h.options.sleep).toHaveBeenCalledTimes(1);
    expect(h.options.log).toHaveBeenLastCalledWith(
      expect.stringContaining('rollout=new status=completed version=5 target=5')
    );
  });
  it('waits for every application while preserving independent rollout identities', async () => {
    const h = harness();
    let secondComplete = false;
    vi.mocked(h.api.applications).mockImplementation(async () => [
      { id: 'app', name: before[0].name, version: 5 },
      { id: 'second', name: 'second-app', version: secondComplete ? 5 : 4 },
    ]);
    vi.mocked(h.api.rollouts).mockImplementation(async (id) => [
      rollout(id === 'app' || secondComplete ? 'completed' : 'progressing', `${id}-new`),
    ]);
    h.options.sleep.mockImplementationOnce(async () => {
      secondComplete = true;
    });
    await waitForContainerRollouts(
      h.api,
      [before[0], { ...before[0], name: 'second-app', applicationId: 'second' }],
      h.options
    );
    expect(h.options.sleep).toHaveBeenCalledTimes(1);
    expect(h.options.log).toHaveBeenLastCalledWith(
      expect.stringContaining('application=second rollout=second-new status=completed')
    );
  });
  it('accepts an unchanged-image retry with a completed rollout and stale list', async () => {
    const h = harness();
    h.set(rollout(), 4);
    const saved = await snapshotApplications(h.api, [before[0].name], h.options);
    await waitForContainerRollouts(h.api, saved, h.options);
    expect(h.options.sleep).not.toHaveBeenCalled();
    expect(h.options.log).toHaveBeenLastCalledWith(
      expect.stringContaining('completed with stale application list version')
    );
  });
  it.each(['pending', 'progressing'])(
    'still waits for %s with version already at target',
    async (status) => {
      const h = harness(rollout(status));
      h.set(rollout(status), 5);
      await expect(waitForContainerRollouts(h.api, before, h.options)).rejects.toThrow(
        /timed out after 100ms/
      );
      expect(h.options.sleep).toHaveBeenCalledTimes(10);
    }
  );
  it('rejects a list version beyond a newly pinned target', async () => {
    const h = harness();
    h.set(rollout(), 6);
    await expect(waitForContainerRollouts(h.api, before, h.options)).rejects.toThrow('superseded');
  });
  it('fails bounded timeout with pinned id/status', async () => {
    const h = harness(rollout('progressing'));
    await expect(waitForContainerRollouts(h.api, before, h.options)).rejects.toThrow(
      /timed out after 100ms.*rollout=new status=progressing/
    );
    expect(h.options.sleep).toHaveBeenCalledTimes(10);
  });
  it('accepts metadata-only modification without requiring a new rollout', async () => {
    const h = harness(rollout('completed', 'old', 4));
    h.set(rollout('completed', 'old', 4), 5);
    await waitForContainerRollouts(h.api, before, h.options);
    expect(h.options.sleep).not.toHaveBeenCalled();
  });
  it('rejects a superseding rollout already present on the first post-deploy read', async () => {
    const h = harness();
    vi.mocked(h.api.rollouts).mockResolvedValue([rollout(), rollout('progressing', 'other', 6)]);
    await expect(waitForContainerRollouts(h.api, before, h.options)).rejects.toThrow(
      /new:5,other:6.*Ambiguous\/superseding/
    );
  });
  it('awaits an existing pending rollout even for an unchanged deployment', async () => {
    const h = harness(rollout('progressing'));
    const pendingBefore = [
      { ...before[0], rollouts: [{ id: 'new', target_version: 5 }, ...before[0].rollouts] },
    ];
    h.options.sleep.mockImplementationOnce(async () => {
      h.set(rollout());
    });
    await waitForContainerRollouts(h.api, pendingBefore, h.options);
    expect(h.options.sleep).toHaveBeenCalledTimes(1);
  });
  it('rejects a superseding deployment', async () => {
    const h = harness(rollout('progressing'));
    h.options.sleep.mockImplementationOnce(async () => {
      h.set(rollout('completed', 'concurrent', 6));
    });
    await expect(waitForContainerRollouts(h.api, before, h.options)).rejects.toThrow('superseded');
  });
  it.each(['failed', 'cancelled', 'canceled', 'replaced', 'unknown'])(
    'fails status=%s',
    async (status) => {
      const h = harness(rollout(status));
      await expect(waitForContainerRollouts(h.api, before, h.options)).rejects.toThrow(
        /gate failed.*rollout=new status=/
      );
      expect(h.options.sleep).not.toHaveBeenCalled();
    }
  );
  it('rejects completed34% rollout', async () => {
    const r = rollout();
    r.steps[0].step_size.percentage = 34;
    const h = harness(r);
    await expect(waitForContainerRollouts(h.api, before, h.options)).rejects.toThrow('non-100%');
  });
  it('reports last target when API fails after initial progress', async () => {
    const h = harness(rollout('progressing'));
    h.options.sleep.mockImplementationOnce(async () => {
      vi.mocked(h.api.rollouts).mockRejectedValue(new Error('HTTP 403'));
    });
    await expect(waitForContainerRollouts(h.api, before, h.options)).rejects.toThrow(
      /rollout=new status=progressing.*HTTP 403/
    );
  });
  it('checks completed state when no container changes', async () => {
    const h = harness(rollout('completed', 'old', 4));
    await waitForContainerRollouts(h.api, before, h.options);
    expect(h.options.sleep).not.toHaveBeenCalled();
  });
  it('rejects a new rollout whose target is already behind the active version', async () => {
    const h = harness();
    await expect(
      waitForContainerRollouts(h.api, [{ ...before[0], version: 6 }], h.options)
    ).rejects.toThrow('regressed');
    h.set(rollout('completed', 'new', 4));
    await expect(waitForContainerRollouts(h.api, before, h.options)).rejects.toThrow(
      'did not advance'
    );
  });
  it('fails when previously observed rollout history disappears', async () => {
    const h = harness();
    vi.mocked(h.api.rollouts).mockResolvedValue([]);
    await expect(waitForContainerRollouts(h.api, before, h.options)).rejects.toThrow(
      'history disappeared'
    );
  });
  it('accepts first direct creation without inventing rollout', async () => {
    const h = harness();
    vi.mocked(h.api.rollouts).mockResolvedValue([]);
    await expect(
      waitForContainerRollouts(
        h.api,
        [{ ...before[0], applicationId: null, version: null, rollouts: [] }],
        h.options
      )
    ).resolves.toBeUndefined();
  });
  it('records absent apps for first install', async () => {
    const h = harness();
    vi.mocked(h.api.applications).mockResolvedValue([]);
    expect(await snapshotApplications(h.api, [before[0].name], h.options)).toEqual([
      { name: before[0].name, applicationId: null, version: null, rollouts: [] },
    ]);
  });
  it('fails if an app disappears', async () => {
    const h = harness();
    vi.mocked(h.api.applications).mockResolvedValue([]);
    await expect(waitForContainerRollouts(h.api, before, h.options)).rejects.toThrow(
      'Missing/replaced'
    );
  });
});
describe('Cloudflare response boundary', () => {
  function pollingApi(
    h: ReturnType<typeof harness>,
    endpoint: 'applications' | 'rollouts',
    failure: () => Promise<Response>,
    persistent = false
  ) {
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const isRollout = String(url).endsWith('/rollouts');
      const targeted = endpoint === 'rollouts' ? isRollout : !isRollout;
      if (targeted && h.options.now() >= 10 && (persistent || h.options.now() === 10))
        return failure();
      return new Response(
        JSON.stringify({
          success: true,
          result: isRollout
            ? [rollout(h.options.now() >= 20 ? 'completed' : 'progressing')]
            : [{ id: 'app', name: before[0].name, version: 5 }],
        })
      );
    });
    return {
      api: createRolloutApi(
        'account',
        'secret-token',
        new AbortController().signal,
        fetcher as typeof fetch
      ),
      fetcher,
    };
  }
  describe.each(['applications', 'rollouts'] as const)('%s reads', (endpoint) => {
    it.each([500, 503, 429, 'network', 'body-network'] as const)(
      'recovers from one mid-rollout %s',
      async (failure) => {
        const h = harness();
        const { api } = pollingApi(h, endpoint, async () => {
          if (failure === 'network') throw new TypeError('secret-token do-not-log');
          if (failure === 'body-network')
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new TypeError('secret-token terminated'));
                },
              })
            );
          return new Response('secret-token do-not-log', { status: failure });
        });
        await expect(waitForContainerRollouts(api, before, h.options)).resolves.toBeUndefined();
        expect(h.options.now()).toBe(20);
        expect(h.options.sleep.mock.calls).toEqual([[10], [10]]);
        expect(h.options.log.mock.calls.flat().join(' ')).toContain('retry');
        expect(h.options.log.mock.calls.flat().join(' ')).not.toContain('secret-token');
        expect(h.options.log).toHaveBeenLastCalledWith(expect.stringContaining('status=completed'));
      }
    );
    it('fails persistent 500s exactly at the deadline with the last error', async () => {
      const h = harness();
      h.options.timeoutMs = 95;
      const { api, fetcher } = pollingApi(
        h,
        endpoint,
        async () => new Response('do-not-log', { status: 500 }),
        true
      );
      await expect(waitForContainerRollouts(api, before, h.options)).rejects.toThrow(
        /timed out after 95ms.*rollout=new status=progressing.*HTTP 500/
      );
      expect(h.options.now()).toBe(95);
      expect(h.options.sleep).toHaveBeenLastCalledWith(5);
      expect(fetcher).toHaveBeenCalledTimes(endpoint === 'applications' ? 11 : 20);
    });
    it.each([401, 403, 404])('fails HTTP %s immediately', async (status) => {
      const h = harness();
      const { api } = pollingApi(
        h,
        endpoint,
        async () => new Response('do-not-log', { status }),
        true
      );
      await expect(waitForContainerRollouts(api, before, h.options)).rejects.toThrow(
        `HTTP ${status}`
      );
      expect(h.options.now()).toBe(10);
      expect(h.options.sleep).toHaveBeenCalledTimes(1);
    });
    it('fails unreadable successful responses immediately', async () => {
      const h = harness();
      const { api } = pollingApi(h, endpoint, async () => new Response('not json'), true);
      await expect(waitForContainerRollouts(api, before, h.options)).rejects.toThrow('Unreadable');
      expect(h.options.now()).toBe(10);
    });
  });

  it('recovers after a 500 followed by a network error in the same rollout', async () => {
    const h = harness();
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const time = h.options.now();
      if (String(url).endsWith('/rollouts')) {
        if (time === 10) return new Response('do-not-log', { status: 500 });
        if (time === 20) throw new TypeError('secret-token do-not-log');
      }
      return new Response(
        JSON.stringify({
          success: true,
          result: String(url).endsWith('/rollouts')
            ? [rollout(time >= 30 ? 'completed' : 'progressing')]
            : [{ id: 'app', name: before[0].name, version: 5 }],
        })
      );
    });
    const api = createRolloutApi(
      'account',
      'secret-token',
      new AbortController().signal,
      fetcher as typeof fetch
    );
    await expect(waitForContainerRollouts(api, before, h.options)).resolves.toBeUndefined();
    expect(h.options.now()).toBe(30);
    expect(h.options.sleep).toHaveBeenCalledTimes(3);
    expect(h.options.log.mock.calls.flat().join(' ')).not.toContain('secret-token');
  });

  it('retains the pinned target through a transient read and rejects supersession', async () => {
    const h = harness();
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const time = h.options.now();
      if (String(url).endsWith('/rollouts') && time === 10)
        return new Response('do-not-log', { status: 500 });
      return new Response(
        JSON.stringify({
          success: true,
          result: String(url).endsWith('/rollouts')
            ? [time >= 20 ? rollout('completed', 'concurrent', 6) : rollout('progressing')]
            : [{ id: 'app', name: before[0].name, version: 5 }],
        })
      );
    });
    const api = createRolloutApi(
      'account',
      'secret-token',
      new AbortController().signal,
      fetcher as typeof fetch
    );
    await expect(waitForContainerRollouts(api, before, h.options)).rejects.toThrow('superseded');
    expect(h.options.now()).toBe(20);
    expect(h.options.sleep).toHaveBeenCalledTimes(2);
  });

  it('does not hide another application failure behind a transient read', async () => {
    const h = harness();
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const path = String(url);
      if (path.endsWith('/app/rollouts')) return new Response('do-not-log', { status: 500 });
      return new Response(
        JSON.stringify({
          success: true,
          result: path.endsWith('/rollouts')
            ? [rollout('failed')]
            : [
                { id: 'app', name: before[0].name, version: 5 },
                { id: 'other', name: 'other-app', version: 5 },
              ],
        })
      );
    });
    const api = createRolloutApi(
      'account',
      'secret-token',
      new AbortController().signal,
      fetcher as typeof fetch
    );
    await expect(
      waitForContainerRollouts(
        api,
        [...before, { ...before[0], name: 'other-app', applicationId: 'other' }],
        h.options
      )
    ).rejects.toThrow('Container rollout failed');
    expect(h.options.sleep).not.toHaveBeenCalled();
  });

  // The snapshot precedes publication, so re-reading cannot hide a deployment's own change.
  it.each(['applications', 'rollouts'] as const)(
    'retries a transient pre-deploy snapshot %s read',
    async (endpoint) => {
      const h = harness();
      const { api, fetcher } = pollingApi(
        h,
        endpoint,
        async () => new Response('do-not-log', { status: 500 })
      );
      await h.options.sleep(10);
      expect(await snapshotApplications(api, [before[0].name], h.options)).toEqual([
        {
          name: before[0].name,
          applicationId: 'app',
          version: 5,
          rollouts: [{ id: 'new', target_version: 5 }],
        },
      ]);
      expect(h.options.sleep).toHaveBeenLastCalledWith(10);
      expect(fetcher).toHaveBeenCalledTimes(endpoint === 'applications' ? 3 : 4);
      expect(h.options.log).toHaveBeenCalledWith(
        'Container snapshot read failed; retry in 10ms: Container rollout API HTTP 500'
      );
      expect(JSON.stringify(h.options.log.mock.calls)).not.toContain('do-not-log');
    }
  );
  it('fails a snapshot that stays unavailable at the deadline', async () => {
    const h = harness();
    const { api } = pollingApi(
      h,
      'applications',
      async () => new Response('do-not-log', { status: 503 }),
      true
    );
    await h.options.sleep(10);
    h.options.sleep.mockClear();
    await expect(snapshotApplications(api, [before[0].name], h.options)).rejects.toThrow(
      'Container snapshot timed out after 100ms; last read error Container rollout API HTTP 503'
    );
    // Backs off 10, 20, 40, then holds at the 40 cap, clamped to the deadline.
    expect(h.options.sleep.mock.calls).toEqual([[10], [20], [40], [30]]);
    expect(h.options.now()).toBe(110);
  });
  it('holds snapshot retries at the backoff cap', async () => {
    const h = harness();
    const { api, fetcher } = pollingApi(
      h,
      'applications',
      async () => new Response('do-not-log', { status: 503 }),
      true
    );
    await h.options.sleep(10);
    h.options.sleep.mockClear();
    await expect(
      snapshotApplications(api, [before[0].name], { ...h.options, timeoutMs: 200 })
    ).rejects.toThrow('Container snapshot timed out after 200ms');
    expect(h.options.sleep.mock.calls).toEqual([[10], [20], [40], [40], [40], [40], [10]]);
    expect(fetcher).toHaveBeenCalledTimes(7);
  });
  it('clamps the last snapshot retry sleep to the deadline', async () => {
    const h = harness();
    const { api } = pollingApi(
      h,
      'applications',
      async () => new Response('do-not-log', { status: 503 }),
      true
    );
    await h.options.sleep(10);
    await expect(
      snapshotApplications(api, [before[0].name], { ...h.options, timeoutMs: 95 })
    ).rejects.toThrow('Container snapshot timed out after 95ms');
    expect(h.options.sleep).toHaveBeenLastCalledWith(25);
    expect(h.options.now()).toBe(105);
  });
  // The API's AbortSignal.timeout fires at about the deadline; a read started then would fail as
  // a transport error and hide the status Cloudflare actually returned.
  it('starts no snapshot read once the deadline has passed', async () => {
    const h = harness();
    const controller = new AbortController();
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new TypeError('aborted');
      return new Response('do-not-log', { status: 503 });
    });
    const sleep = h.options.sleep;
    const options = {
      ...h.options,
      sleep: async (ms: number) => {
        await sleep(ms);
        if (h.options.now() >= 100) controller.abort();
      },
    };
    const api = createRolloutApi('account', 'secret-token', controller.signal, fetcher);
    await expect(snapshotApplications(api, [before[0].name], options)).rejects.toThrow(
      'Container snapshot timed out after 100ms; last read error Container rollout API HTTP 503'
    );
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
  it.each([401, 403])('keeps a %s snapshot failure immediate', async (status) => {
    const h = harness();
    const { api, fetcher } = pollingApi(
      h,
      'applications',
      async () => new Response('do-not-log', { status }),
      true
    );
    await h.options.sleep(10);
    h.options.sleep.mockClear();
    await expect(snapshotApplications(api, [before[0].name], h.options)).rejects.toThrow(
      `HTTP ${status}`
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(h.options.sleep).not.toHaveBeenCalled();
  });

  it('accepts completed pinned rollout when list is stale and application GET is current', async () => {
    const application = { id: 'app', name: before[0].name, version: 5 };
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      const result = path.endsWith('/rollouts')
        ? [rollout(), rollout('completed', 'old', 4)]
        : path.endsWith('/app')
          ? application // Live GET response is an object, not an array.
          : [{ ...application, version: 4 }];
      return new Response(JSON.stringify({ success: true, result }));
    });
    const api = createRolloutApi(
      'account',
      'secret',
      new AbortController().signal,
      fetcher as typeof fetch
    );
    const h = harness();
    // Record the independently available detail evidence; the gate need not depend on it.
    const detail = await fetcher(
      'https://api.cloudflare.com/client/v4/accounts/account/containers/applications/app'
    );
    expect(await detail.json()).toEqual({ success: true, result: application });
    await expect(waitForContainerRollouts(api, before, h.options)).resolves.toBeUndefined();
    expect(h.options.sleep).not.toHaveBeenCalled();
    expect(h.options.log).toHaveBeenLastCalledWith(
      expect.stringContaining(
        'stale application list version (application=app rollout=new status=completed version=4 target=5)'
      )
    );
  });

  it('snapshots and waits through the HTTP boundary without Wrangler stdout on either engine path', async () => {
    let activeVersion = 4;
    let records = [rollout('completed', 'old', 4)];
    const fetcher = vi.fn(
      async (url: string | URL | Request) =>
        new Response(
          JSON.stringify({
            success: true,
            result: String(url).endsWith('/rollouts')
              ? records
              : [{ id: 'app', name: before[0].name, version: activeVersion }],
          })
        )
    );
    const api = createRolloutApi(
      'account',
      'secret',
      new AbortController().signal,
      fetcher as typeof fetch
    );
    const saved = parseSnapshot(
      JSON.parse(
        JSON.stringify(await snapshotApplications(api, [before[0].name], harness().options))
      )
    );
    records = [rollout('progressing'), ...records];
    const h = harness();
    h.options.sleep.mockImplementationOnce(async () => {
      records = [rollout(), rollout('completed', 'old', 4)];
      activeVersion = 5;
    });
    await waitForContainerRollouts(api, saved, h.options);
    expect(h.options.sleep).toHaveBeenCalledTimes(1);
    expect(h.options.log.mock.calls[0][0]).toContain('version=4 target=5');
    expect(h.options.log.mock.calls[1][0]).toContain('version=5 target=5');
  });

  function api(body: unknown, status = 200) {
    return createRolloutApi(
      'account',
      'secret-token',
      new AbortController().signal,
      vi.fn(async () => new Response(JSON.stringify(body), { status })) as typeof fetch
    );
  }
  it('strips sensitive configurations', async () => {
    expect(
      await api({
        success: true,
        result: [
          { id: 'app', name: 'name', version: 1, configuration: { env: { SECRET: 'do-not-log' } } },
        ],
      }).applications(['name'])
    ).toEqual([{ id: 'app', name: 'name', version: 1 }]);
  });
  it('keeps the image of a configuration and nothing else of it', async () => {
    const configuration = { image: 'repo@sha256:1', env: { SECRET: 'do-not-log' } };
    expect(
      await api({
        success: true,
        result: [{ id: 'app', name: 'name', version: 1, configuration }],
      }).applications(['name'])
    ).toEqual([{ id: 'app', name: 'name', version: 1, image: 'repo@sha256:1' }]);
    const steps = [{ status: 'completed', step_size: { percentage: 100 } }];
    expect(
      await api({
        success: true,
        result: [
          {
            id: 'r',
            status: 'completed',
            target_version: 2,
            target_configuration: configuration,
            steps,
          },
        ],
      }).rollouts('app')
    ).toEqual([
      { id: 'r', status: 'completed', target_version: 2, targetImage: 'repo@sha256:1', steps },
    ]);
  });
  // 2026-12-09: an installer service's builder application has "version": null. Validating every
  // record in the account failed every GitHub Actions deploy to it with "Unreadable container
  // API version", although none of them deploys that application.
  const foreignBuilder = {
    id: 'builder',
    name: 'sam-maintenance-0123456789abcdef-builder',
    version: null,
    scheduling_policy: 'durable_object',
  };
  it('ignores an application it was not asked about, even one with no version', async () => {
    expect(
      await api({
        success: true,
        result: [foreignBuilder, { id: 'app', name: 'name', version: 7 }],
      }).applications(['name'])
    ).toEqual([{ id: 'app', name: 'name', version: 7 }]);
  });
  it('still rejects a named application with no version', async () => {
    await expect(
      api({ success: true, result: [foreignBuilder] }).applications([foreignBuilder.name])
    ).rejects.toThrow('Unreadable container API version');
  });
  it('rejects a record whose name cannot be read, whoever owns it', async () => {
    await expect(
      api({
        success: true,
        result: [
          { id: 'x', version: 1 },
          { id: 'app', name: 'name', version: 7 },
        ],
      }).applications(['name'])
    ).rejects.toThrow('Unreadable container API identifier/status');
  });
  it('refuses to be asked about no application at all', async () => {
    await expect(api({ success: true, result: [foreignBuilder] }).applications([])).rejects.toThrow(
      'No container application named'
    );
  });
  it('rejects two records with a requested name', async () => {
    await expect(
      api({
        success: true,
        result: [
          { id: 'one', name: 'name', version: 7 },
          { id: 'two', name: 'name', version: 8 },
        ],
      }).applications(['name'])
    ).rejects.toThrow('Duplicate container application name');
  });
  it('waits for its own rollout beside a foreign application with no version', async () => {
    const h = harness();
    const fetcher = vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith('/rollouts')
        ? new Response(
            JSON.stringify({ success: true, result: [rollout(), rollout('completed', 'old', 4)] })
          )
        : new Response(
            JSON.stringify({
              success: true,
              result: [foreignBuilder, { id: 'app', name: before[0].name, version: 5 }],
            })
          )
    );
    const real = createRolloutApi(
      'account',
      'secret-token',
      new AbortController().signal,
      fetcher as typeof fetch
    );
    await expect(waitForContainerRollouts(real, before, h.options)).resolves.toBeUndefined();
    expect(h.options.log).toHaveBeenLastCalledWith(
      expect.stringContaining('rollout=new status=completed version=5 target=5')
    );
  });
  it('takes a snapshot of its own applications beside a foreign one with no version', async () => {
    const fetcher = vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith('/rollouts')
        ? new Response(JSON.stringify({ success: true, result: [] }))
        : new Response(
            JSON.stringify({
              success: true,
              result: [foreignBuilder, { id: 'app', name: 'name', version: 7 }],
            })
          )
    );
    const real = createRolloutApi(
      'account',
      'secret-token',
      new AbortController().signal,
      fetcher as typeof fetch
    );
    expect(
      await snapshotApplications(real, ['name', 'not-created-yet'], harness().options)
    ).toEqual([
      { name: 'name', applicationId: 'app', version: 7, rollouts: [] },
      { name: 'not-created-yet', applicationId: null, version: null, rollouts: [] },
    ]);
  });
  it.each([403, 500])('fails HTTP%s without response body', async (status) => {
    await expect(api({ secret: 'do-not-log' }, status).applications(['name'])).rejects.toThrow(
      `HTTP ${status}`
    );
  });
  it.each([
    { success: false, result: [] },
    { success: true, result: {} },
    { success: true, result: [{ id: 'id', name: 'name' }] },
  ])('rejects malformed/API-failure response', async (body) => {
    await expect(api(body).applications(['name'])).rejects.toThrow('Unreadable');
  });
  it('rejects incomplete result pages', async () => {
    await expect(
      api({ success: true, result: [], result_info: { total_count: 2 } }).applications(['name'])
    ).rejects.toThrow('Incomplete');
  });
  it('rejects unreadable rollout steps', async () => {
    await expect(
      api({
        success: true,
        result: [{ id: 'r', status: 'completed', target_version: 2 }],
      }).rollouts('app')
    ).rejects.toThrow('Unreadable');
  });
  it('validates configurable timing and saved identity state', () => {
    expect(
      readRolloutTiming({
        CONTAINER_ROLLOUT_TIMEOUT_MS: '200',
        CONTAINER_ROLLOUT_POLL_INTERVAL_MS: '10',
      })
    ).toEqual({ timeoutMs: 200, pollIntervalMs: 10, retryInitialMs: 5_000, retryMaxMs: 60_000 });
    expect(
      readRolloutTiming({
        CONTAINER_SNAPSHOT_RETRY_INITIAL_MS: '100',
        CONTAINER_SNAPSHOT_RETRY_MAX_MS: '900',
      })
    ).toMatchObject({ retryInitialMs: 100, retryMaxMs: 900 });
    expect(() => readRolloutTiming({ CONTAINER_SNAPSHOT_RETRY_MAX_MS: '0' })).toThrow(
      'positive integer'
    );
    expect(() => readRolloutTiming({ CONTAINER_ROLLOUT_TIMEOUT_MS: 'Infinity' })).toThrow(
      'positive integer'
    );
    expect(parseSnapshot(before)).toEqual(before);
    expect(() => parseSnapshot([{ ...before[0], version: '4' }])).toThrow('Unreadable');
  });
  it('matches Wrangler naming including explicit names', () => {
    expect(
      containerApplicationNames(
        '[[containers]]\nclass_name="VmAgentContainer"\n[[containers]]\nname="explicit"',
        'fork-api-prod',
        'production'
      )
    ).toEqual(['fork-api-prod-vmagentcontainer-production', 'explicit']);
  });
});
