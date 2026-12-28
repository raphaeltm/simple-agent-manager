import type { ProviderCatalog } from '@simple-agent-manager/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DefaultCapacityPoolsPanel } from '../../../src/components/project-settings/DefaultCapacityPoolsPanel';
import { ApiClientError } from '../../../src/lib/api/client';
import { providerCatalog, response, summary } from './compute-pool-fixtures';

const mocks = vi.hoisted(() => ({
  fetchProjectDefaultCapacityPools: vi.fn(),
  fetchUserDefaultCapacityPools: vi.fn(),
  fetchInstallationDefaultCapacityPools: vi.fn(),
  reconcileProjectDefaultCapacityPools: vi.fn(),
  reconcileUserDefaultCapacityPools: vi.fn(),
  reconcileInstallationDefaultCapacityPools: vi.fn(),
  updateProjectDefaultCapacityPools: vi.fn(),
  updateUserDefaultCapacityPools: vi.fn(),
  updateInstallationDefaultCapacityPools: vi.fn(),
  useProviderCatalog: vi.fn(),
  listMachines: vi.fn(),
  providerCatalogs: [] as ProviderCatalog[],
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../../../src/hooks/useQueryScope', () => ({
  useQueryScope: () => 'user-1',
}));

vi.mock('../../../src/hooks/useProviderCatalog', () => ({
  useProviderCatalog: (...args: unknown[]) => {
    mocks.useProviderCatalog(...args);
    return {
      catalogs: mocks.providerCatalogs,
      catalog: mocks.providerCatalogs[0] ?? null,
      loading: false,
      isRefreshing: false,
    };
  },
}));

vi.mock('../../../src/hooks/useToast', () => ({
  useToast: () => mocks.toast,
}));

vi.mock('../../../src/lib/api/machines', () => ({ listMachines: mocks.listMachines }));

vi.mock('../../../src/lib/api/capacity-pools', () => ({
  fetchProjectDefaultCapacityPools: mocks.fetchProjectDefaultCapacityPools,
  fetchUserDefaultCapacityPools: mocks.fetchUserDefaultCapacityPools,
  fetchInstallationDefaultCapacityPools: mocks.fetchInstallationDefaultCapacityPools,
  reconcileProjectDefaultCapacityPools: mocks.reconcileProjectDefaultCapacityPools,
  reconcileUserDefaultCapacityPools: mocks.reconcileUserDefaultCapacityPools,
  reconcileInstallationDefaultCapacityPools: mocks.reconcileInstallationDefaultCapacityPools,
  updateProjectDefaultCapacityPools: mocks.updateProjectDefaultCapacityPools,
  updateUserDefaultCapacityPools: mocks.updateUserDefaultCapacityPools,
  updateInstallationDefaultCapacityPools: mocks.updateInstallationDefaultCapacityPools,
}));

function machines(list: unknown[], poolProjects: unknown[] = []) {
  return {
    machines: list,
    toolUpdates: { enabled: true, secondFactor: true, waitHours: 24, waitUntil: null },
    registrationEnabled: true,
    maxMachines: 5,
    poolProjects,
  };
}

function renderPanel(
  props:
    { scope?: 'project'; projectId: string } | { scope: 'user' } | { scope: 'installation' } = {
    projectId: 'project-1',
  }
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const rendered = render(<DefaultCapacityPoolsPanel {...props} />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </MemoryRouter>
    ),
  });
  return Object.assign(rendered, { queryClient });
}

describe('DefaultCapacityPoolsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.providerCatalogs = [providerCatalog()];
    mocks.listMachines.mockResolvedValue(machines([]));
  });

  describe("a person's own machines", () => {
    const attic = {
      id: 'join-1',
      nodeId: 'node-1',
      name: 'Attic',
      poolScope: 'user',
      projectId: null,
      status: 'running',
      healthStatus: 'healthy',
      lastHeartbeatAt: '2026-01-01T00:00:00.000Z',
    };

    it('are the whole pool when it has no cloud account, and it is not called empty', async () => {
      mocks.listMachines.mockResolvedValue(machines([attic, { ...attic, id: 'j2', nodeId: null }]));
      const pool = { ...summary('user'), sources: [], candidates: [] };
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(response('user', pool));
      renderPanel({ scope: 'user' });
      expect(await screen.findByRole('link', { name: /Attic/ })).toHaveAttribute(
        'href',
        '/nodes/node-1'
      );
      expect(screen.getByText('Online')).toBeInTheDocument();
      expect(screen.getByText(/Work runs on your own machine\./)).toBeInTheDocument();
      expect(screen.queryByText(/empty|Instant sessions only/i)).toBeNull();
      expect(screen.getByRole('link', { name: 'Add a machine' })).toHaveAttribute(
        'href',
        '/nodes?add=machine&pool=user'
      );
    });

    it('stand beside the cloud machines of a pool that has both', async () => {
      mocks.listMachines.mockResolvedValue(machines([attic]));
      const both = summary('user');
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(
        response('user', {
          ...both,
          candidates: both.candidates.map((entry) => ({ ...entry, status: 'disabled' as const })),
        })
      );
      renderPanel({ scope: 'user' });
      expect(await screen.findByText('Your own machines only')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /Attic/ })).toBeInTheDocument();
      expect(screen.queryByText(/Instant sessions only|is empty/)).toBeNull();
    });

    it('are not shown as ready when none of them is on', async () => {
      mocks.listMachines.mockResolvedValue(machines([{ ...attic, healthStatus: 'unhealthy' }]));
      const both = summary('user');
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(
        response('user', {
          ...both,
          candidates: both.candidates.map((entry) => ({ ...entry, status: 'disabled' as const })),
        })
      );
      renderPanel({ scope: 'user' });
      expect(await screen.findByText('Your own machines only · none online')).toBeInTheDocument();
      expect(screen.getByText('Offline')).toBeInTheDocument();
    });

    it('decide whether the pool is empty, so it is not called that before they are known', async () => {
      let answer: (value: unknown) => void = () => undefined;
      mocks.listMachines.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const pool = { ...summary('user'), sources: [], candidates: [] };
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(response('user', pool));
      renderPanel({ scope: 'user' });
      expect(await screen.findByText('Loading your machines…')).toBeInTheDocument();
      expect(screen.queryByText(/Instant sessions only/)).toBeNull();
      answer(machines([]));
      expect(await screen.findByText(/Empty · Instant sessions only/)).toBeInTheDocument();
    });

    it('that cannot be loaded are not taken for an empty pool', async () => {
      mocks.listMachines.mockRejectedValue(new Error('down'));
      const pool = { ...summary('user'), sources: [], candidates: [] };
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(response('user', pool));
      renderPanel({ scope: 'user' });
      expect(await screen.findByText(/Could not load your own machines/)).toBeInTheDocument();
      expect(screen.queryByText(/Instant sessions only/)).toBeNull();
    });

    it('cannot be added while an admin has turned that off', async () => {
      mocks.listMachines.mockResolvedValue({ ...machines([attic]), registrationEnabled: false });
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(response('user', summary('user')));
      renderPanel({ scope: 'user' });
      expect(await screen.findByRole('link', { name: /Attic/ })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Add a machine' })).toBeNull();
    });

    it('are listed only in the project they are in', async () => {
      mocks.listMachines.mockResolvedValue(
        machines([
          { ...attic, poolScope: 'project', projectId: 'project-1' },
          { ...attic, id: 'j2', name: 'Cellar', poolScope: 'project', projectId: 'project-2' },
          { ...attic, id: 'j3', name: 'Garage' },
          {
            ...attic,
            id: 'j4',
            name: 'Shed',
            poolScope: 'project',
            projectId: 'project-1',
            status: 'error',
          },
        ])
      );
      mocks.fetchProjectDefaultCapacityPools.mockResolvedValue(
        response('project', { ...summary('project'), sources: [], candidates: [] })
      );
      renderPanel({ projectId: 'project-1' });
      const list = await screen.findByRole('region', { name: 'Your own machines' });
      expect(
        within(list)
          .getAllByRole('link')
          .map((link) => link.textContent)
      ).toEqual(['AtticOnline', 'ShedNot in use']);
      // Every choice in the editor is about cloud machines, and this pool has none.
      expect(screen.queryByRole('button', { name: /Save/ })).toBeNull();
    });

    it('control: a pool with neither still reads as empty', async () => {
      const none = summary('user');
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(
        response('user', {
          ...none,
          candidates: none.candidates.map((entry) => ({ ...entry, status: 'disabled' as const })),
        })
      );
      renderPanel({ scope: 'user' });
      expect(await screen.findByText(/Empty · Instant sessions only/)).toBeInTheDocument();
    });

    it("of others do not hide which pool this person's chats use", async () => {
      mocks.fetchProjectDefaultCapacityPools.mockResolvedValue({
        ...response('project', { ...summary('project'), sources: [], candidates: [] }),
        effective: summary('user'),
      });
      renderPanel({ projectId: 'project-1' });
      expect(await screen.findByText(/This project uses/)).toHaveTextContent(
        'your personal compute pool'
      );
      expect(screen.queryByText(/Instant sessions only|No machines are allowed/)).toBeNull();
    });

    it('can be added to a project only by someone who manages its pool', async () => {
      mocks.fetchProjectDefaultCapacityPools.mockResolvedValue(
        response('project', summary('project'))
      );
      const { unmount } = renderPanel({ projectId: 'project-1' });
      expect(await screen.findByText(/^Ready · \d+ in pool$/)).toBeInTheDocument();
      await waitFor(() => expect(mocks.listMachines).toHaveBeenCalled());
      expect(screen.queryByRole('link', { name: 'Add a machine' })).toBeNull();
      unmount();

      mocks.listMachines.mockResolvedValue(machines([], [{ id: 'project-1', name: 'Website' }]));
      renderPanel({ projectId: 'project-1' });
      expect(await screen.findByRole('link', { name: 'Add a machine' })).toHaveAttribute(
        'href',
        '/nodes?add=machine&pool=project-1'
      );
    });

    it('are never offered for the shared pool', async () => {
      mocks.fetchInstallationDefaultCapacityPools.mockResolvedValue(
        response('installation', summary('installation'))
      );
      renderPanel({ scope: 'installation' });
      expect(await screen.findByText(/^Ready · \d+ in pool$/)).toBeInTheDocument();
      expect(mocks.listMachines).not.toHaveBeenCalled();
    });
  });

  it.each([
    {
      props: { projectId: 'project-1' } as const,
      setup: () =>
        mocks.fetchProjectDefaultCapacityPools.mockResolvedValue(
          response('project', summary('project'))
        ),
      expected: { scope: 'project', projectId: 'project-1' },
    },
    {
      props: { scope: 'user' } as const,
      setup: () =>
        mocks.fetchUserDefaultCapacityPools.mockResolvedValue(response('user', summary('user'))),
      expected: { scope: 'user', projectId: null },
    },
    {
      props: { scope: 'installation' } as const,
      setup: () =>
        mocks.fetchInstallationDefaultCapacityPools.mockResolvedValue(
          response('installation', summary('installation'))
        ),
      expected: { scope: 'installation', projectId: null },
    },
  ])('requests $expected.scope-scoped provider catalogs', ({ props, setup, expected }) => {
    setup();

    const rendered = renderPanel(props);

    expect(mocks.useProviderCatalog).toHaveBeenCalledWith('user-1', expected);
    rendered.unmount();
  });

  it.each([
    {
      props: { projectId: 'project-1' } as const,
      setup: () =>
        mocks.fetchProjectDefaultCapacityPools.mockResolvedValue(
          response('project', summary('project'))
        ),
      assertFetch: () =>
        expect(mocks.fetchProjectDefaultCapacityPools).toHaveBeenCalledWith('project-1'),
    },
    {
      props: { scope: 'user' } as const,
      setup: () =>
        mocks.fetchUserDefaultCapacityPools.mockResolvedValue(response('user', summary('user'))),
      assertFetch: () => expect(mocks.fetchUserDefaultCapacityPools).toHaveBeenCalledWith(),
    },
    {
      props: { scope: 'installation' } as const,
      setup: () =>
        mocks.fetchInstallationDefaultCapacityPools.mockResolvedValue(
          response('installation', summary('installation'))
        ),
      assertFetch: () => expect(mocks.fetchInstallationDefaultCapacityPools).toHaveBeenCalledWith(),
    },
  ])(
    'loads $props.scope defaults without forcing reconciliation',
    async ({ props, setup, assertFetch }) => {
      setup();

      renderPanel(props);

      await waitFor(assertFetch);
    }
  );

  describe('default workspace fit warning', () => {
    /**
     * The installation's resolved placement settings, as the pool response carries them
     * (`resolveSafeCapacityPoolPlacementSettingsSummary()`). The fixture pool allows a 2 vCPU /
     * 4 GB and a 4 vCPU / 8 GB machine.
     */
    function withInstallationSettings(
      platformDefaults: { minVcpu: number; minMemoryGb: number },
      hostMemoryReserveMb: number
    ) {
      const base = response('installation', summary('installation'));
      // Keep candidate foreign keys aligned with the installation source in this response.
      base.effective!.candidates = base.effective!.candidates.map((candidate) => ({
        ...candidate,
        capacitySourceId: base.effective!.sources[0]!.id,
      }));
      return {
        ...base,
        placementSettings: {
          version: 1,
          sourceGeneration: 1,
          legacyWorkloadAdapterVersion: 1,
          selectionWeights: { priority: 1, price: 1, fit: 1, capacity: 1, candidateOrder: 1 },
          rolloutCohortPercent: 100,
          source: {
            legacyWorkloadMapping: 'default' as const,
            platformDefaults: 'persisted' as const,
            selection: 'default' as const,
          },
          resourceDefaults: {
            legacyWorkloadMapping: {} as never,
            platformDefaults: { ...platformDefaults, minDiskGb: 15, exclusiveNode: false },
          },
          hostMemoryReserveMb,
        },
      };
    }

    it('warns on the personal page when the shared pool cannot fit the installation default', async () => {
      // Installation override: default workspaces ask for 8 GB. The 8 GB machine keeps 1 GB
      // for its host, so nothing allowed can place one.
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(
        withInstallationSettings({ minVcpu: 2, minMemoryGb: 8 }, 1024)
      );

      renderPanel({ scope: 'user' });

      const warning = await screen.findByText(/No allowed machine can run a default workspace/);
      expect(warning).toHaveTextContent('It needs 2 vCPU, 8 GB of memory and 15 GB of disk');
      expect(warning).toHaveTextContent('keeps 1 GB of memory for itself');
      expect(warning).toHaveTextContent('at least 2 vCPU, 9 GB of memory and 15 GB of disk');
      expect(screen.getByText(/Your work uses the shared compute pool/)).toBeInTheDocument();
    });

    it('warns when the installation host reserve leaves too little memory', async () => {
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(
        withInstallationSettings({ minVcpu: 2, minMemoryGb: 4 }, 5120)
      );

      renderPanel({ scope: 'user' });

      expect(
        await screen.findByText(/No allowed machine can run a default workspace/)
      ).toHaveTextContent('keeps 5 GB of memory for itself');
    });

    it.each([
      ['last-known-unavailable', true],
      ['available', false],
    ] as const)(
      'uses only currently available fitting machines (%s)',
      async (availability, warns) => {
        const body = withInstallationSettings({ minVcpu: 2, minMemoryGb: 4 }, 1024);
        body.effective!.candidates = body.effective!.candidates.map((candidate) => ({
          ...candidate,
          catalogAvailability:
            candidate.providerInstanceType === 'cpx31' ? availability : 'available',
          providerInstanceCatalogSource: 'api',
        }));
        mocks.fetchUserDefaultCapacityPools.mockResolvedValue(body);

        renderPanel({ scope: 'user' });

        expect(await screen.findByText(/Allowed machines/)).toBeInTheDocument();
        const warning = screen.queryByText(/No allowed machine can run a default workspace/);
        if (warns) expect(warning).toBeInTheDocument();
        else expect(warning).not.toBeInTheDocument();
      }
    );

    it('does not let an available disabled candidate rescue an unavailable active candidate in the same cell', async () => {
      const body = withInstallationSettings({ minVcpu: 2, minMemoryGb: 4 }, 1024);
      const fitting = body.effective!.candidates.find(
        (candidate) => candidate.providerInstanceType === 'cpx31'
      )!;
      body.effective!.candidates = body.effective!.candidates.map((candidate) => ({
        ...candidate,
        catalogAvailability: candidate.id === fitting.id ? 'last-known-unavailable' : 'available',
        providerInstanceCatalogSource: 'api',
      }));
      body.effective!.candidates.push({
        ...fitting,
        id: 'fitting-disabled',
        status: 'disabled',
        catalogAvailability: 'available',
        providerInstanceCatalogSource: 'api',
      });
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(body);

      renderPanel({ scope: 'user' });

      expect(
        await screen.findByText(/No allowed machine can run a default workspace/)
      ).toBeInTheDocument();
    });

    it('shows the pool state warning instead when the pool cannot be used at all', async () => {
      const body = withInstallationSettings({ minVcpu: 2, minMemoryGb: 8 }, 1024);
      body.effective = { ...body.effective!, effectiveState: 'catalog-unavailable' };
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(body);

      renderPanel({ scope: 'user' });

      expect(
        await screen.findByText("SAM couldn't read the provider's machine list. Try Refresh.")
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/No allowed machine can run a default workspace/)
      ).not.toBeInTheDocument();
    });

    /** The shared pool with its 8 GB machine moved to a second account, switched off or not. */
    function withSecondAccount(switchedOff: boolean) {
      const body = withInstallationSettings({ minVcpu: 2, minMemoryGb: 4 }, 1024);
      const effective = body.effective!;
      const second = { ...effective.sources[0]!, id: 'source-off', platformCredentialId: 'pc-2' };
      body.effective = {
        ...effective,
        pool: { ...effective.pool, excludedSourceIds: switchedOff ? ['source-off'] : [] },
        sources: [...effective.sources, second],
        candidates: effective.candidates.map((candidate) =>
          candidate.providerInstanceType === 'cpx31'
            ? { ...candidate, capacitySourceId: 'source-off' }
            : candidate
        ),
      };
      return body;
    }

    it('ignores machines of a switched-off account, which placement never uses', async () => {
      // Left on: the 4 GB machine keeps 1 GB, so only the switched-off 8 GB one could fit.
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(withSecondAccount(true));

      renderPanel({ scope: 'user' });

      expect(
        await screen.findByText(/No allowed machine can run a default workspace/)
      ).toBeInTheDocument();
    });

    it.each([
      ['disabled', true],
      ['active', false],
    ] as const)('requires an active fitting capacity source (%s)', async (status, warns) => {
      const body = withSecondAccount(false);
      body.effective!.sources = body.effective!.sources.map((source) =>
        source.id === 'source-off' ? { ...source, status } : source
      );
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(body);

      renderPanel({ scope: 'user' });

      expect(await screen.findByText(/Allowed machines/)).toBeInTheDocument();
      const warning = screen.queryByText(/No allowed machine can run a default workspace/);
      if (warns) expect(warning).toBeInTheDocument();
      else expect(warning).not.toBeInTheDocument();
    });

    it('counts the same machine when its account is on (control)', async () => {
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(withSecondAccount(false));

      renderPanel({ scope: 'user' });

      expect(await screen.findByText(/Allowed machines/)).toBeInTheDocument();
      expect(
        screen.queryByText(/No allowed machine can run a default workspace/)
      ).not.toBeInTheDocument();
    });

    /** What an ordinary user without a pool receives: the shared pool's safe summary only. */
    function safeSharedSummary(memoryMb: number, platformDefaults: { minMemoryGb: number }) {
      const { placementSettings } = withInstallationSettings(
        { minVcpu: 2, minMemoryGb: platformDefaults.minMemoryGb },
        1024
      );
      return {
        ...response(null, null),
        placementSettings,
        effectiveSummary: {
          scope: 'installation' as const,
          state: 'configured-ready' as const,
          strategy: 'balanced' as const,
          exhaustionPolicy: 'queue' as const,
          availableCandidateCount: 1,
          nativeOfferings: [
            {
              provider: 'hetzner' as const,
              location: 'fsn1',
              providerInstanceType: 'cx23',
              displayName: 'cx23',
              vcpu: 2,
              memoryMb,
              diskGb: 40,
              price: '€4.49/mo',
            },
          ],
        },
      };
    }

    it('warns an ordinary user whose shared pool cannot fit the installation default', async () => {
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(
        safeSharedSummary(4096, { minMemoryGb: 4 })
      );

      renderPanel({ scope: 'user' });

      expect(await screen.findByText("You're using shared machines")).toBeInTheDocument();
      expect(screen.getByText(/No allowed machine can run a default workspace/)).toHaveTextContent(
        'at least 2 vCPU, 5 GB of memory and 15 GB of disk'
      );
    });

    it('stays quiet for an ordinary user whose shared pool fits (control)', async () => {
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(
        safeSharedSummary(8192, { minMemoryGb: 4 })
      );

      renderPanel({ scope: 'user' });

      expect(await screen.findByText("You're using shared machines")).toBeInTheDocument();
      expect(
        screen.queryByText(/No allowed machine can run a default workspace/)
      ).not.toBeInTheDocument();
    });

    it('stays quiet when an allowed machine fits the installation default', async () => {
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue(
        withInstallationSettings({ minVcpu: 2, minMemoryGb: 4 }, 1024)
      );

      renderPanel({ scope: 'user' });

      // Liveness: the pool rendered, so the absence below is not a page that never loaded.
      expect(await screen.findByText('Allowed machines (2)')).toBeInTheDocument();
      expect(
        screen.queryByText(/No allowed machine can run a default workspace/)
      ).not.toBeInTheDocument();
    });
  });

  it('shows the personal pool read-only on a project without its own pool', async () => {
    mocks.fetchProjectDefaultCapacityPools.mockResolvedValue(response('user', summary('user')));

    renderPanel();

    expect(
      await screen.findByText(/This project uses your personal compute pool/)
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit your pool' })).toHaveAttribute(
      'href',
      '/settings/infrastructure'
    );
    expect(
      screen.getByRole('link', { name: 'connect a cloud account to the project' })
    ).toHaveAttribute('href', '/projects/project-1/settings/accounts?connect=cloud:any');
    expect(screen.getByText('Allowed machines (2)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  });

  it('names the regions of a fallback pool without calling its machines unavailable', async () => {
    // The project-scoped catalog request covers project credentials only, so the personal
    // pool a project falls back to arrives without a catalog of its own (seen on staging).
    mocks.providerCatalogs = [];
    mocks.fetchProjectDefaultCapacityPools.mockResolvedValue(response('user', summary('user')));

    renderPanel();

    expect(
      await screen.findByText(/This project uses your personal compute pool/)
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'SAM can start Hetzner machines in Falkenstein or Ashburn, from cx22 (2 vCPU, 4 GB RAM, €3.79/mo) to cpx31 (4 vCPU, 8 GB RAM, €13.10/mo).'
      )
    ).toBeInTheDocument();
    expect(screen.queryAllByText(/not currently offered/i)).toHaveLength(0);
  });

  it.each([
    {
      props: { projectId: 'project-1' } as const,
      fetchMock: () => mocks.fetchProjectDefaultCapacityPools,
      title: 'No machines for this project yet',
      action: 'Connect a cloud account to this project',
      href: '/projects/project-1/settings/accounts?connect=cloud:any',
    },
    {
      props: { scope: 'user' } as const,
      fetchMock: () => mocks.fetchUserDefaultCapacityPools,
      title: 'No machines yet',
      action: 'Connect a cloud account',
      href: '/settings/infrastructure?connect=any',
    },
    {
      props: { scope: 'installation' } as const,
      fetchMock: () => mocks.fetchInstallationDefaultCapacityPools,
      title: 'No platform cloud account yet',
      action: 'Add a platform credential',
      href: '/admin/credentials',
    },
  ])(
    'guides $props.scope scope without a pool: $title',
    async ({ props, fetchMock, title, action, href }) => {
      fetchMock().mockResolvedValue(response(null, null));

      renderPanel(props);

      expect(await screen.findByText(title)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: action })).toHaveAttribute('href', href);
    }
  );

  it('tells people without a pool that shared machines are running their work', async () => {
    mocks.fetchUserDefaultCapacityPools.mockResolvedValue({
      ...response(null, null),
      effectiveSummary: {
        scope: 'installation',
        state: 'configured-ready',
        strategy: 'balanced',
        exhaustionPolicy: 'queue',
        availableCandidateCount: 1,
        nativeOfferings: [
          {
            provider: 'hetzner',
            location: 'fsn1',
            providerInstanceType: 'cx23',
            displayName: 'cx23',
            vcpu: 2,
            memoryMb: 4096,
            diskGb: 40,
            price: '€4.49/mo',
          },
        ],
      },
    });

    renderPanel({ scope: 'user' });

    expect(await screen.findByText("You're using shared machines")).toBeInTheDocument();
    expect(screen.getByText(/Hetzner cx23 in Falkenstein/)).toBeInTheDocument();
    expect(screen.queryByText(/required/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect a cloud account' })).toHaveAttribute(
      'href',
      '/settings/infrastructure?connect=any'
    );
  });

  it('refreshes the machine list and shows the result', async () => {
    mocks.fetchProjectDefaultCapacityPools.mockResolvedValue(response(null, null));
    mocks.reconcileProjectDefaultCapacityPools.mockResolvedValue(response('user', summary('user')));

    renderPanel();

    expect(await screen.findByText('No machines for this project yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh machine list' }));

    expect(
      await screen.findByText(/This project uses your personal compute pool/)
    ).toBeInTheDocument();
    expect(mocks.reconcileProjectDefaultCapacityPools).toHaveBeenCalledWith('project-1');
    expect(mocks.toast.success).toHaveBeenCalledWith('Machine list refreshed');
  });

  it.each(['project', 'user', 'installation'] as const)(
    'keeps a ready %s pool editable while showing a safe refresh recovery notice',
    async (scope) => {
      const ready = {
        ...summary(scope),
        candidates: summary(scope).candidates.map((candidate) => ({
          ...candidate,
          capacitySourceId: `source-${scope}`,
        })),
        effectiveState: 'configured-ready' as const,
        diagnostics: ['catalog-refresh-failed', '<script>unsafe provider failure</script>'],
      };
      const recovered = { ...ready, diagnostics: [] };
      const fetch =
        scope === 'project'
          ? mocks.fetchProjectDefaultCapacityPools
          : scope === 'user'
            ? mocks.fetchUserDefaultCapacityPools
            : mocks.fetchInstallationDefaultCapacityPools;
      const reconcile =
        scope === 'project'
          ? mocks.reconcileProjectDefaultCapacityPools
          : scope === 'user'
            ? mocks.reconcileUserDefaultCapacityPools
            : mocks.reconcileInstallationDefaultCapacityPools;
      fetch.mockResolvedValue(response(scope, ready));
      reconcile.mockResolvedValue(response(scope, recovered));

      renderPanel(scope === 'project' ? { projectId: 'project-1' } : { scope });

      expect(
        await screen.findByText(
          'Machine list refresh failed. Check the connected cloud accounts, then select Refresh to retry.'
        )
      ).toBeInTheDocument();
      expect(screen.getByText('Ready · 2 in pool')).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: /^Use .+ in this pool$/ })).toBeEnabled();
      expect(screen.getAllByRole('button', { name: 'Refresh machine list' })).toHaveLength(1);
      expect(screen.queryByText(/unsafe provider failure/)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Refresh machine list' }));
      await waitFor(() => expect(reconcile).toHaveBeenCalledOnce());
      if (scope === 'project') expect(reconcile).toHaveBeenCalledWith('project-1');
      else expect(reconcile).toHaveBeenCalledWith();
      await waitFor(() =>
        expect(screen.queryByText(/Machine list refresh failed/)).not.toBeInTheDocument()
      );
      expect(screen.getByRole('switch', { name: /^Use .+ in this pool$/ })).toBeEnabled();
    }
  );

  it('shows no refresh failure notice for a normal ready pool', async () => {
    mocks.fetchUserDefaultCapacityPools.mockResolvedValue(
      response('user', {
        ...summary('user'),
        candidates: summary('user').candidates.map((candidate) => ({
          ...candidate,
          capacitySourceId: 'source-user',
        })),
        effectiveState: 'configured-ready',
        diagnostics: [],
      })
    );
    renderPanel({ scope: 'user' });
    expect(await screen.findByRole('switch', { name: /^Use .+ in this pool$/ })).toBeEnabled();
    expect(screen.queryByText(/Machine list refresh failed/)).not.toBeInTheDocument();
  });

  it('explains a permission error in plain words', async () => {
    mocks.fetchProjectDefaultCapacityPools.mockRejectedValue(
      new ApiClientError('FORBIDDEN', 'Project capability is required', 403)
    );

    renderPanel();

    expect(
      await screen.findByText(
        "You don't have access to this project's compute pool. Ask a project owner or admin."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText('Project capability is required')).not.toBeInTheDocument();
  });

  it('shows a deterministic error state', async () => {
    mocks.fetchProjectDefaultCapacityPools.mockRejectedValue(
      new Error('Project capability is required')
    );

    renderPanel();

    await waitFor(() =>
      expect(screen.getByText('Project capability is required')).toBeInTheDocument()
    );
  });
});

/**
 * A project pool with three serving sources (Hetzner from the loaded catalog, Google Cloud and
 * Scaleway without catalog rows; Scaleway allows nothing) plus a source whose only candidate is
 * deleted, which the server would reject in `sourceOrder`.
 */
