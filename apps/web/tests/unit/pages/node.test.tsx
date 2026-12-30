import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom does not implement window.matchMedia — stub it for hooks that check media queries
beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';

const mocks = vi.hoisted(() => ({
  getNode: vi.fn(),
  listWorkspaces: vi.fn(),
  listNodeEvents: vi.fn(),
  stopNode: vi.fn(),
  stopWorkspace: vi.fn(),
  deleteNode: vi.fn(),
  confirmNodeManualDeletion: vi.fn(),
  getNodeSystemInfo: vi.fn(),
  getNodeLogs: vi.fn().mockResolvedValue({ entries: [], nextCursor: null, hasMore: false }),
  getNodeLogStreamUrl: vi.fn().mockReturnValue('ws://localhost/logs/stream'),
  listNodeContainers: vi.fn().mockResolvedValue({ containers: [] }),
  webSocket: vi.fn(function () {
    return { close: vi.fn() };
  }),
  listMachines: vi.fn(),
  updateMachine: vi.fn(),
  fetchUserDefaultCapacityPools: vi.fn(),
}));

let confirmSpy: ReturnType<typeof vi.spyOn>;

// `useQueryScope()` reads the authenticated identity, and every migrated query
// is keyed by it. Without a provider `useAuth` throws, so supply a stable identity.
vi.mock('../../../src/components/AuthProvider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'user@example.com', name: 'Test User' } }),
}));

vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api')>()),
  getNode: mocks.getNode,
  listWorkspaces: mocks.listWorkspaces,
  listNodeEvents: mocks.listNodeEvents,
  stopNode: mocks.stopNode,
  stopWorkspace: mocks.stopWorkspace,
  deleteNode: mocks.deleteNode,
  confirmNodeManualDeletion: mocks.confirmNodeManualDeletion,
  getNodeSystemInfo: mocks.getNodeSystemInfo,
  getNodeLogs: mocks.getNodeLogs,
  getNodeLogStreamUrl: mocks.getNodeLogStreamUrl,
  listNodeContainers: mocks.listNodeContainers,
}));

vi.mock('../../../src/lib/api/machines', () => ({
  listMachines: mocks.listMachines,
  updateMachine: mocks.updateMachine,
}));

vi.mock('../../../src/lib/api/capacity-pools', () => ({
  fetchUserDefaultCapacityPools: mocks.fetchUserDefaultCapacityPools,
  fetchProjectDefaultCapacityPools: mocks.fetchUserDefaultCapacityPools,
  fetchInstallationDefaultCapacityPools: vi.fn(),
}));

vi.mock('../../../src/hooks/useNodeSystemInfo', () => ({
  useNodeSystemInfo: () => ({ systemInfo: null, loading: false, isRefreshing: false, error: null }),
}));

vi.mock('../../../src/components/UserMenu', () => ({
  UserMenu: () => <div data-testid="user-menu" />,
}));

import { ToastProvider } from '../../../src/hooks/useToast';
import { Node } from '../../../src/pages/Node';
import { QueryTestWrapper } from '../../test-utils/query-test-utils';

function renderNode(path: string) {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/nodes/:id" element={<Node />} />
          <Route path="/nodes" element={<div data-testid="nodes-list-page">Nodes</div>} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: QueryTestWrapper }
  );
}

describe('Node page', () => {
  afterEach(() => vi.unstubAllGlobals());

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('WebSocket', mocks.webSocket);
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocks.getNode.mockResolvedValue({
      id: 'node-1',
      name: 'Node 1',
      status: 'running',
      healthStatus: 'healthy',
      vmSize: 'medium',
      vmLocation: 'nbg1',
      ipAddress: '1.1.1.1',
      lastHeartbeatAt: '2026-01-01T00:00:00.000Z',
      heartbeatStaleAfterSeconds: 180,
      errorMessage: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    mocks.listWorkspaces.mockResolvedValue([
      {
        id: 'ws-1',
        nodeId: 'node-1',
        name: 'Workspace 1',
        displayName: 'Workspace 1',
        repository: 'acme/repo',
        branch: 'main',
        status: 'running',
        vmSize: 'medium',
        vmLocation: 'nbg1',
        vmIp: null,
        lastActivityAt: null,
        errorMessage: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        url: 'https://ws-ws-1.example.com',
      },
    ]);
    mocks.listNodeEvents.mockResolvedValue({
      events: [
        {
          id: 'evt-1',
          nodeId: 'node-1',
          workspaceId: null,
          level: 'info',
          type: 'node.started',
          message: 'Node started',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      nextCursor: null,
    });
    mocks.stopNode.mockResolvedValue({ status: 'stopped' });
    mocks.deleteNode.mockResolvedValue({ success: true });
    mocks.confirmNodeManualDeletion.mockResolvedValue({ success: true });
  });

  it('renders node details and controls', async () => {
    renderNode('/nodes/node-1');

    await waitFor(() => {
      expect(screen.getAllByText('Node 1').length).toBeGreaterThanOrEqual(1);
    });

    expect(screen.getByRole('button', { name: /stop node/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /delete node/i })).toBeInTheDocument();
    expect(screen.getByText('Last Heartbeat')).toBeInTheDocument();

    // Events are fetched asynchronously via control plane proxy
    await waitFor(() => {
      expect(mocks.listNodeEvents).toHaveBeenCalled();
    });
    expect(await screen.findByText('Node started')).toBeInTheDocument();
  });

  it('keeps logs and their live connection for a running rented node', async () => {
    const node = await mocks.getNode();
    mocks.getNode.mockResolvedValue({ ...node, nodeClass: 'managed' });
    renderNode('/nodes/node-1');
    expect(await screen.findByText('Logs', { exact: true })).toBeInTheDocument();
    await waitFor(() => expect(mocks.webSocket).toHaveBeenCalledWith('ws://localhost/logs/stream'));
    expect(mocks.getNodeLogs).toHaveBeenCalled();
  });

  it('does not offer manual workspace creation from node detail', async () => {
    renderNode('/nodes/node-1');

    await waitFor(() => {
      expect(screen.getAllByText('Node 1').length).toBeGreaterThanOrEqual(1);
    });

    // Liveness: the page actions and the workspaces section rendered.
    expect(screen.getByRole('button', { name: /stop node/i })).toBeInTheDocument();
    expect(await screen.findByText('Workspaces')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create workspace/i })).not.toBeInTheDocument();
  });

  it('shows stop/delete confirmations and calls lifecycle APIs', async () => {
    renderNode('/nodes/node-1');

    await waitFor(() => {
      expect(screen.getAllByText('Node 1').length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.click(screen.getByRole('button', { name: /stop node/i }));
    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('Stop node "Node 1"?'));
      expect(mocks.stopNode).toHaveBeenCalledWith('node-1');
    });

    fireEvent.click(screen.getByRole('button', { name: /delete node/i }));
    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('Delete node "Node 1"?'));
      expect(mocks.deleteNode).toHaveBeenCalledWith('node-1');
    });
  });

  it('lets the owner remove a node SAM failed to delete, after confirming', async () => {
    mocks.getNode.mockResolvedValue({
      ...(await mocks.getNode()),
      status: 'destroying',
      healthStatus: 'stale',
      cloudProvider: 'hetzner',
      errorMessage:
        'Cannot strictly delete node node-1: exact provider credential binding is missing',
    });
    renderNode('/nodes/node-1');

    const button = await screen.findByRole('button', { name: /i already deleted this server/i });

    // Declining the confirmation must not touch the node.
    confirmSpy.mockReturnValueOnce(false);
    fireEvent.click(button);
    expect(confirmSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('Only continue if you have already deleted it yourself')
    );
    expect(mocks.confirmNodeManualDeletion).not.toHaveBeenCalled();

    fireEvent.click(button);
    await waitFor(() => {
      expect(mocks.confirmNodeManualDeletion).toHaveBeenCalledWith('node-1');
    });
    expect(await screen.findByTestId('nodes-list-page')).toBeInTheDocument();
  });

  it('warns a deployment node owner about hosted environments before manual removal', async () => {
    mocks.getNode.mockResolvedValue({
      ...(await mocks.getNode()),
      status: 'destroying',
      nodeRole: 'deployment',
      cloudProvider: 'hetzner',
      deploymentEnvironments: [{ id: 'env-1', name: 'production' }],
    });
    confirmSpy.mockReturnValue(false);
    renderNode('/nodes/node-1');

    fireEvent.click(await screen.findByRole('button', { name: /i already deleted this server/i }));

    expect(confirmSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('deployment node hosting 1 deployment environment: production')
    );
    expect(mocks.confirmNodeManualDeletion).not.toHaveBeenCalled();
  });

  it('keeps the node page and shows the server refusal when the provider still has the server', async () => {
    mocks.getNode.mockResolvedValue({
      ...(await mocks.getNode()),
      status: 'error',
      cloudProvider: 'hetzner',
    });
    mocks.confirmNodeManualDeletion.mockRejectedValue(
      new Error('Server 123 still exists at hetzner. Delete it there first, then try again.')
    );
    renderNode('/nodes/node-1');

    fireEvent.click(await screen.findByRole('button', { name: /i already deleted this server/i }));

    expect(await screen.findByText(/still exists at hetzner/i)).toBeInTheDocument();
    expect(screen.queryByTestId('nodes-list-page')).not.toBeInTheDocument();
  });

  it('does not offer manual removal for a running node', async () => {
    renderNode('/nodes/node-1');

    expect(await screen.findByRole('button', { name: /delete node/i })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /i already deleted this server/i })
    ).not.toBeInTheDocument();
  });

  it('shows error with retry when events fail to load', async () => {
    mocks.listNodeEvents.mockRejectedValue(new Error('Network timeout'));

    renderNode('/nodes/node-1');

    await waitFor(() => {
      expect(screen.getAllByText('Node 1').length).toBeGreaterThanOrEqual(1);
    });

    // Should show the events error with retry button
    await waitFor(() => {
      expect(screen.getByText(/Failed to load events/)).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();

    // Retry should call the API again
    mocks.listNodeEvents.mockResolvedValue({
      events: [
        {
          id: 'evt-1',
          nodeId: 'node-1',
          workspaceId: null,
          level: 'info',
          type: 'node.started',
          message: 'Node started',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      nextCursor: null,
    });

    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(screen.getByText('Node started')).toBeInTheDocument();
    });
    expect(screen.queryByText(/Failed to load events/)).not.toBeInTheDocument();
  });

  describe('a machine of your own', () => {
    const machine = {
      id: 'join-1',
      nodeId: 'node-1',
      name: 'studio',
      poolScope: 'user',
      projectId: null,
      projectName: null,
      codeExpiresAt: null,
      status: 'running',
      healthStatus: 'healthy',
      lastHeartbeatAt: '2026-01-01T00:00:00.000Z',
      agentVersion: 'v1',
      os: 'linux',
      arch: 'amd64',
    };

    beforeEach(async () => {
      const node = await mocks.getNode();
      mocks.getNode.mockResolvedValue({
        ...node,
        name: 'studio',
        nodeClass: 'user-owned',
        cloudProvider: null,
        lastHeartbeatAt: '2026-01-01T00:00:00.000Z',
        healthStatus: 'unhealthy',
      });
      mocks.listWorkspaces.mockResolvedValue([]);
      mocks.updateMachine.mockReset().mockResolvedValue(undefined);
      mocks.deleteNode.mockReset().mockResolvedValue({ success: true });
      mocks.fetchUserDefaultCapacityPools.mockResolvedValue({
        effectiveSummary: { scope: 'project' },
      });
      mocks.listMachines.mockResolvedValue({
        machines: [machine],
        toolUpdates: { enabled: true, secondFactor: true, waitHours: 24, waitUntil: null },
        registrationEnabled: true,
        maxMachines: 5,
        poolProjects: [{ id: 'proj-web', name: 'Website' }],
      });
    });

    it('is described in its own words, and SAM offers no server actions for it', async () => {
      renderNode('/nodes/node-1');
      expect(await screen.findByText('Offline')).toBeInTheDocument();
      expect(await screen.findByText('All your chats')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Remove machine' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: /stop node|delete node/i })).toBeNull();
      expect(screen.queryByText(/unhealthy|type unknown|compatibility estimate/i)).toBeNull();
    });

    it.each([
      [{ keptChats: 3, keptBytes: 4_509_715_661 }, '3 · 4.2 GB on disk'],
      [{ keptChats: 1, keptBytes: 0 }, '1'], // not measured yet
      [{ keptChats: 0, keptBytes: 0 }, 'None'],
      [{}, null], // an earlier release of SAM on the machine
    ])('says how many chats sleep there: %o', async (lastMetrics, text) => {
      const node = await mocks.getNode();
      mocks.getNode.mockResolvedValue({ ...node, lastMetrics });
      renderNode('/nodes/node-1');
      expect(await screen.findByText('Offline')).toBeInTheDocument();
      const label = screen.queryByText('Sleeping chats');
      expect(label?.nextElementSibling?.textContent ?? null).toBe(text);
    });

    it.each(['darwin', 'linux'])(
      'does not offer host logs or open a live log connection on an own machine: %s',
      async (os) => {
        const node = await mocks.getNode();
        mocks.getNode.mockResolvedValue({ ...node, status: 'running' });
        const listed = await mocks.listMachines();
        mocks.listMachines.mockResolvedValue({ ...listed, machines: [{ ...machine, os }] });
        renderNode('/nodes/node-1');
        expect(await screen.findByText('All your chats')).toBeInTheDocument();
        expect(screen.queryByText('Logs', { exact: true })).not.toBeInTheDocument();
        expect(mocks.getNodeLogs).not.toHaveBeenCalled();
        expect(mocks.webSocket).not.toHaveBeenCalled();
      }
    );

    it.each(['darwin', 'linux'])(
      'shows Docker information only for a Linux machine: %s',
      async (os) => {
        const node = await mocks.getNode();
        mocks.getNode.mockResolvedValue({ ...node, status: 'running' });
        const listed = await mocks.listMachines();
        mocks.listMachines.mockResolvedValue({ ...listed, machines: [{ ...machine, os }] });
        renderNode('/nodes/node-1');
        expect(await screen.findByText('All your chats')).toBeInTheDocument();
        await waitFor(() => expect(mocks.listMachines).toHaveBeenCalled());
        if (os === 'linux')
          expect(await screen.findByText('Docker info unavailable.')).toBeInTheDocument();
        else expect(screen.queryByText('Docker info unavailable.')).not.toBeInTheDocument();
      }
    );

    it('says how many open chats an update of Docker interrupts', async () => {
      const node = await mocks.getNode();
      mocks.getNode.mockResolvedValue({
        ...node,
        healthStatus: 'healthy',
        lastHeartbeatAt: new Date().toISOString(),
      });
      const tools = [
        { id: 'docker', version: '27.3.1', latest: '29.1.2', old: true, canUpdate: true },
      ];
      const listed = await mocks.listMachines();
      mocks.listMachines.mockResolvedValue({
        ...listed,
        machines: [
          { ...machine, lastHeartbeatAt: new Date().toISOString(), tools, toolUpdate: null },
        ],
      });
      const statuses = [
        'running',
        'creating',
        'recovery',
        'sleeping',
        'stopped',
        'deleted',
        'error',
      ];
      mocks.listWorkspaces.mockResolvedValue(
        statuses.map((status) => ({ id: status, nodeId: 'node-1', name: status, status }))
      );
      renderNode('/nodes/node-1');
      fireEvent.click(await screen.findByRole('button', { name: 'Update Docker' }));
      expect(await screen.findByText(/The 3 chats that are open on this machine/)).toBeVisible();
    });

    it('can be renamed, which leaves its pool alone', async () => {
      renderNode('/nodes/node-1');
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Rename or move' })).toBeEnabled()
      );
      fireEvent.click(screen.getByRole('button', { name: 'Rename or move' }));
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: '  attic  ' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(mocks.updateMachine).toHaveBeenCalledWith('node-1', { name: 'attic' })
      );
      await waitFor(() => expect(screen.queryByLabelText('Name')).toBeNull());
      expect(await screen.findByText('Machine saved')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Rename or move' })).toHaveFocus();
    });

    it('can be moved to a project, and a refusal keeps the form open', async () => {
      mocks.updateMachine.mockRejectedValueOnce(new Error('Try again.'));
      renderNode('/nodes/node-1');
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Rename or move' })).toBeEnabled()
      );
      fireEvent.click(screen.getByRole('button', { name: 'Rename or move' }));
      fireEvent.change(screen.getByLabelText('Use it for'), { target: { value: 'proj-web' } });
      expect(screen.getByText('Chats that are open on it keep running.')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText('Try again.')).toBeInTheDocument();
      expect(mocks.updateMachine).toHaveBeenCalledWith('node-1', {
        pool: { scope: 'project', projectId: 'proj-web' },
      });
      expect(screen.getByLabelText('Use it for')).toHaveValue('proj-web');
    });

    it('can be moved from one project to another, without a button to remove it in reach', async () => {
      mocks.listMachines.mockResolvedValue({
        machines: [
          { ...machine, poolScope: 'project', projectId: 'proj-web', projectName: 'Website' },
        ],
        toolUpdates: { enabled: true, secondFactor: true, waitHours: 24, waitUntil: null },
        registrationEnabled: true,
        maxMachines: 5,
        poolProjects: [
          { id: 'proj-web', name: 'Website' },
          { id: 'proj-shop', name: 'Shop' },
        ],
      });
      renderNode('/nodes/node-1');
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Rename or move' })).toBeEnabled()
      );
      fireEvent.click(screen.getByRole('button', { name: 'Rename or move' }));
      expect(screen.getByRole('heading', { name: 'Rename or move' })).toHaveFocus();
      expect(screen.queryByRole('button', { name: 'Remove machine' })).toBeNull();
      expect(screen.getByLabelText('Use it for')).toHaveValue('proj-web');
      fireEvent.change(screen.getByLabelText('Use it for'), { target: { value: 'proj-shop' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(mocks.updateMachine).toHaveBeenCalledWith('node-1', {
          pool: { scope: 'project', projectId: 'proj-shop' },
        })
      );
    });

    it.each([
      ['Website', 'Your chats in Website'],
      [null, 'Your chats in a project you cannot open'],
    ])(
      'can still be renamed in a project where its owner may no longer add machines (%s)',
      async (projectName, use) => {
        mocks.listMachines.mockResolvedValue({
          machines: [{ ...machine, poolScope: 'project', projectId: 'proj-web', projectName }],
          toolUpdates: { enabled: true, secondFactor: true, waitHours: 24, waitUntil: null },
          registrationEnabled: true,
          maxMachines: 5,
          poolProjects: [{ id: 'proj-shop', name: 'Shop' }],
        });
        renderNode('/nodes/node-1');
        await waitFor(() =>
          expect(screen.getByRole('button', { name: 'Rename or move' })).toBeEnabled()
        );
        fireEvent.click(screen.getByRole('button', { name: 'Rename or move' }));
        const select = screen.getByLabelText('Use it for');
        expect(select).toHaveValue('proj-web');
        expect(select).toBeValid();
        expect(within(select).getByRole('option', { name: use })).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'attic' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        await waitFor(() =>
          expect(mocks.updateMachine).toHaveBeenCalledWith('node-1', { name: 'attic' })
        );
      }
    );

    it('says why it cannot be changed when its details do not load', async () => {
      mocks.listMachines.mockRejectedValue(new Error('down'));
      renderNode('/nodes/node-1');
      expect(await screen.findByText(/Could not load this machine's name and pool/)).toBeVisible();
      expect(screen.getByRole('button', { name: 'Remove machine' })).toBeEnabled();
    });

    it('is removed only after a confirmation', async () => {
      renderNode('/nodes/node-1');
      fireEvent.click(await screen.findByRole('button', { name: 'Remove machine' }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('stay on the machine until you uninstall SAM');
      expect(mocks.deleteNode).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove machine' }));
      await waitFor(() => expect(mocks.deleteNode).toHaveBeenCalledWith('node-1'));
    });
  });

  // On a person's own machine Stop saves the chat as sleeping and starts ending the workspace;
  // the row can still be listed (as sleeping) when the answer arrives, or already be gone.
  const SLEEPING_STOP_ANSWER = {
    status: 'sleeping',
    workspaceId: 'ws-1',
    chatSessionId: 'chat-1',
    snapshotExpiresAt: '2026-01-08T00:00:00.000Z',
  } as const;

  it('shows a workspace whose Stop kept the chat as sleeping, and says the chat was saved', async () => {
    mocks.stopWorkspace.mockImplementation(async () => {
      // The deletion is queued but not done: the list still holds the row, now sleeping.
      mocks.listWorkspaces.mockResolvedValue([
        {
          id: 'ws-1',
          nodeId: 'node-1',
          name: 'Workspace 1',
          displayName: 'Workspace 1',
          status: 'sleeping',
        },
      ]);
      return SLEEPING_STOP_ANSWER;
    });
    renderNode('/nodes/node-1');
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Workspace 1' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop' }));

    expect(
      await screen.findByText('Chat saved. It sleeps until you send it a message.')
    ).toBeInTheDocument();
    expect(mocks.stopWorkspace).toHaveBeenCalledWith('ws-1');
    expect(await screen.findAllByText(/sleeping/i)).not.toHaveLength(0);
    expect(screen.queryByText('Workspace stopping')).toBeNull();
  });

  it('drops the workspace once the list no longer holds it', async () => {
    mocks.stopWorkspace.mockImplementation(async () => {
      mocks.listWorkspaces.mockResolvedValue([]);
      return SLEEPING_STOP_ANSWER;
    });
    renderNode('/nodes/node-1');
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Workspace 1' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop' }));

    expect(
      await screen.findByText('Chat saved. It sleeps until you send it a message.')
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Actions for Workspace 1' })).toBeNull()
    );
  });

  it('control: an ordinary workspace Stop still shows the workspace stopping', async () => {
    mocks.stopWorkspace.mockResolvedValue({ status: 'stopping' });
    renderNode('/nodes/node-1');
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Workspace 1' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop' }));

    expect(await screen.findByText('Workspace stopping')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Actions for Workspace 1' })).toBeInTheDocument();
    expect(screen.queryByText(/Chat saved/)).toBeNull();
  });

  it('optimistically shows node as stopping when stop is clicked', async () => {
    mocks.stopNode.mockReturnValue(new Promise(() => {}));

    renderNode('/nodes/node-1');

    await waitFor(() => {
      expect(screen.getAllByText('Node 1').length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.click(screen.getByRole('button', { name: /stop node/i }));

    // Optimistic: stop button should show "Stopping..." text
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^stopping\.\.\.$/i })).toBeInTheDocument();
    });
  });

  it('reverts optimistic stop on API failure', async () => {
    mocks.stopNode.mockRejectedValue(new Error('Server error'));

    renderNode('/nodes/node-1');

    await waitFor(() => {
      expect(screen.getAllByText('Node 1').length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.click(screen.getByRole('button', { name: /stop node/i }));

    // Should revert: stop button should be available again (not in "stopping" state)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^stop node$/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^stop node$/i })).not.toBeDisabled();
    });
  });

  it('renders stale health state with heartbeat freshness text', async () => {
    mocks.getNode.mockResolvedValue({
      id: 'node-1',
      name: 'Node 1',
      status: 'running',
      healthStatus: 'stale',
      vmSize: 'medium',
      vmLocation: 'nbg1',
      ipAddress: '1.1.1.1',
      lastHeartbeatAt: '2026-01-01T00:00:00.000Z',
      heartbeatStaleAfterSeconds: 180,
      errorMessage: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    renderNode('/nodes/node-1');

    await waitFor(() => {
      expect(screen.getByText('Last Heartbeat')).toBeInTheDocument();
    });

    expect(screen.getAllByText(/stale/i).length).toBeGreaterThan(0);
  });
});
