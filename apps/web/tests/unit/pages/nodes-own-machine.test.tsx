import type { Machine, MachinesResponse, NodeResponse } from '@simple-agent-manager/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithQuery } from '../../test-utils/query-test-utils';

const mocks = vi.hoisted(() => ({
  listNodes: vi.fn(),
  deleteNode: vi.fn(),
  listMachines: vi.fn(),
  createMachineJoinCode: vi.fn(),
  fetchUserDefaultCapacityPools: vi.fn(),
  fetchProjectDefaultCapacityPools: vi.fn(),
}));

vi.mock('../../../src/components/AuthProvider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'user@example.com', name: 'Test User' } }),
}));
vi.mock('../../../src/components/UserMenu', () => ({ UserMenu: () => null }));
vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api')>()),
  listNodes: mocks.listNodes,
  deleteNode: mocks.deleteNode,
  getNodeResourceUsage: async () => ({ workspaces: [], windowMinutes: 60 }),
}));
vi.mock('../../../src/lib/api/machines', () => ({
  listMachines: mocks.listMachines,
  createMachineJoinCode: mocks.createMachineJoinCode,
}));
vi.mock('../../../src/lib/api/capacity-pools', () => ({
  fetchUserDefaultCapacityPools: mocks.fetchUserDefaultCapacityPools,
  fetchProjectDefaultCapacityPools: mocks.fetchProjectDefaultCapacityPools,
  fetchInstallationDefaultCapacityPools: vi.fn(),
}));
vi.mock('../../../src/lib/poll-intervals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/poll-intervals')>()),
  MACHINE_JOIN_POLL_MS: 10,
}));

import { ToastProvider } from '../../../src/hooks/useToast';
import { Nodes } from '../../../src/pages/Nodes';

const COMMAND =
  '{ echo SAM_JOIN_CODE=x; curl -fsSL https://api.example.com/api/machines/install.sh; } | sudo sh';

/** What the server knows; the page only ever learns it by asking. */
let server: MachinesResponse;

function machine(overrides: Partial<Machine> = {}): Machine {
  return {
    id: 'join-1',
    nodeId: 'node-1',
    name: 'Attic',
    poolScope: 'user',
    projectId: null,
    projectName: null,
    codeExpiresAt: null,
    status: 'running',
    healthStatus: 'healthy',
    lastHeartbeatAt: new Date().toISOString(),
    agentVersion: 'v1',
    os: 'linux',
    arch: 'amd64',
    ...overrides,
  };
}

function ownNode(overrides: Partial<NodeResponse> = {}): NodeResponse {
  return {
    id: 'node-1',
    name: 'Attic',
    nodeClass: 'user-owned',
    status: 'running',
    healthStatus: 'healthy',
    vmSize: 'medium',
    vmLocation: 'own-machine',
    nodeRole: 'workspace',
    lastHeartbeatAt: new Date().toISOString(),
    heartbeatStaleAfterSeconds: 180,
    errorMessage: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as NodeResponse;
}

function renderPage(entry: string | { pathname: string; state: unknown } = '/nodes') {
  return renderWithQuery(
    <MemoryRouter initialEntries={[entry]}>
      <ToastProvider>
        <Routes>
          <Route path="/nodes" element={<Nodes />} />
          <Route path="/nodes/:id" element={<p>Machine page</p>} />
        </Routes>
      </ToastProvider>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  server = {
    machines: [],
    toolUpdates: { enabled: true, secondFactor: true, waitHours: 24, waitUntil: null },
    registrationEnabled: true,
    maxMachines: 5,
    poolProjects: [{ id: 'proj-web', name: 'Website' }],
  };
  mocks.listNodes.mockResolvedValue([]);
  mocks.listMachines.mockImplementation(async () => structuredClone(server));
  mocks.fetchUserDefaultCapacityPools.mockResolvedValue({ effectiveSummary: { scope: 'user' } });
  mocks.fetchProjectDefaultCapacityPools.mockResolvedValue({
    effectiveSummary: { scope: 'project' },
  });
  mocks.createMachineJoinCode.mockImplementation(async ({ name, pool }) => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    server.machines = [
      machine({
        nodeId: null,
        name,
        poolScope: pool.scope,
        projectId: pool.projectId ?? null,
        projectName: pool.projectId ? 'Website' : null,
        status: null,
        healthStatus: null,
        lastHeartbeatAt: null,
        codeExpiresAt: expiresAt,
      }),
    ];
    return { id: 'join-1', code: 'x', expiresAt, command: COMMAND };
  });
});

async function getCommand(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText('Name'), 'Attic');
  await user.click(screen.getByRole('button', { name: 'Get the command' }));
}

describe('adding a machine', () => {
  it('goes from a name to an online machine without a reload', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Add a machine' }));
    await screen.findByRole('option', { name: 'Your chats in Website' });
    await user.selectOptions(screen.getByLabelText('Use it for'), 'proj-web');
    await getCommand(user);

    expect(await screen.findByText(COMMAND)).toBeInTheDocument();
    expect(mocks.createMachineJoinCode.mock.calls[0]?.[0]).toEqual({
      name: 'Attic',
      pool: { scope: 'project', projectId: 'proj-web' },
    });
    expect(screen.getByText('Waiting for your machine…')).toBeInTheDocument();

    const [joining] = server.machines;
    server.machines = [{ ...joining!, nodeId: 'node-9', status: 'running', healthStatus: 'stale' }];
    const status = screen.getByRole('status');
    await waitFor(() => expect(status).toHaveTextContent(/has joined and is starting up/));

    server.machines = [
      {
        ...server.machines[0]!,
        healthStatus: 'healthy',
        lastHeartbeatAt: new Date().toISOString(),
      },
    ];
    mocks.listNodes.mockResolvedValue([ownNode({ id: 'node-9' })]);
    // The same element, so a screen reader reads each change out.
    await waitFor(() =>
      expect(status).toHaveTextContent('Attic is online. Used for: Your chats in Website.')
    );
    expect(status).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Add Attic' })).toHaveFocus();
    expect(screen.queryByText(COMMAND)).toBeNull();
    // The list under the form learned about it too, and the page stops asking.
    expect(await screen.findByRole('article', { name: /Attic/ })).toBeInTheDocument();
    const asked = mocks.listMachines.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(mocks.listMachines.mock.calls.length).toBe(asked);

    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText(/is online\./)).toBeNull();
    expect(screen.getByRole('button', { name: 'Add a machine' })).toHaveFocus();
  });

  it('offers a new command once the old one has expired unused', async () => {
    const user = userEvent.setup();
    mocks.createMachineJoinCode.mockResolvedValueOnce({
      id: 'join-old',
      code: 'old',
      expiresAt: new Date(Date.now() + 50).toISOString(),
      command: 'old command',
    });
    renderPage('/nodes?add=machine');
    await getCommand(user);
    expect(await screen.findByText(/no longer works/)).toBeInTheDocument();
    expect(screen.queryByText('old command')).toBeNull();
    // Nothing can join with it any more, so the page stops asking.
    const asked = mocks.listMachines.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(mocks.listMachines.mock.calls.length).toBe(asked);

    await user.click(screen.getByRole('button', { name: 'Get a new command' }));
    expect(await screen.findByText(COMMAND)).toBeInTheDocument();
    expect(mocks.createMachineJoinCode.mock.calls[1]?.[0]).toEqual(
      mocks.createMachineJoinCode.mock.calls[0]?.[0]
    );
  });

  it('does not call a command unused when its machine joined and then went quiet', async () => {
    const user = userEvent.setup();
    renderPage('/nodes?add=machine');
    mocks.createMachineJoinCode.mockImplementationOnce(async ({ name }) => {
      server.machines = [machine({ name, healthStatus: 'unhealthy' })];
      return {
        id: 'join-1',
        code: 'x',
        expiresAt: new Date(Date.now() - 1000).toISOString(),
        command: COMMAND,
      };
    });
    await getCommand(user);
    expect(await screen.findByText(/has joined but does not answer now/)).toBeInTheDocument();
    expect(screen.queryByText(/no longer works/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Open the machine' })).toHaveAttribute(
      'href',
      '/nodes/node-1'
    );
  });

  it('does not wait for a machine that failed', async () => {
    const user = userEvent.setup();
    renderPage('/nodes?add=machine');
    await getCommand(user);
    await screen.findByText('Waiting for your machine…');
    server.machines = [machine({ status: 'error', healthStatus: 'unhealthy' })];
    expect(await screen.findByText('The machine has joined but cannot be used now.')).toBeVisible();
  });

  it('needs a name', async () => {
    const user = userEvent.setup();
    renderPage('/nodes?add=machine');
    const name = await screen.findByLabelText('Name');
    await user.click(screen.getByRole('button', { name: 'Get the command' }));
    expect(name).toBeInvalid();
    await user.type(name, '   ');
    await user.click(screen.getByRole('button', { name: 'Get the command' }));
    expect(name).toBeInvalid();
    expect(mocks.createMachineJoinCode).not.toHaveBeenCalled();
  });

  it('puts the focus on the form when it opens', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Add a machine' }));
    expect(await screen.findByRole('heading', { name: 'Add a machine of your own' })).toHaveFocus();
  });

  it('says so when it cannot load what the person may add to', async () => {
    mocks.listMachines.mockRejectedValue(new Error('down'));
    renderPage('/nodes?add=machine');
    expect(await screen.findByText(/Could not load your machines and projects/)).toBeVisible();
  });

  it('opens on all chats for a link to the personal pool', async () => {
    renderPage('/nodes?add=machine&pool=user');
    expect(await screen.findByLabelText('Use it for')).toHaveValue('user');
  });

  it('says what changes in a project that uses another pool today', async () => {
    mocks.fetchProjectDefaultCapacityPools.mockResolvedValue({
      effectiveSummary: { scope: 'user' },
    });
    renderPage('/nodes?add=machine&pool=proj-web');
    expect(
      await screen.findByText(/Today your chats in this project run on your own compute pool/)
    ).toBeVisible();
  });

  it('opens from a link on the pool it names, but not on one the person may not add to', async () => {
    const user = userEvent.setup();
    const { unmount } = renderPage('/nodes?add=machine&pool=proj-web');
    await waitFor(() => expect(screen.getByLabelText('Use it for')).toHaveValue('proj-web'));
    unmount();

    renderPage('/nodes?add=machine&pool=proj-other');
    await screen.findByRole('option', { name: 'Your chats in Website' });
    await user.type(screen.getByLabelText('Name'), 'Attic');
    expect(screen.getByLabelText('Use it for')).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Get the command' }));
    expect(screen.getByLabelText('Use it for')).toBeInvalid();
    expect(mocks.createMachineJoinCode).not.toHaveBeenCalled();
  });

  it('says so when the machine takes the chats over from the shared cloud machines', async () => {
    mocks.fetchUserDefaultCapacityPools.mockResolvedValue({
      effectiveSummary: { scope: 'installation' },
    });
    renderPage('/nodes?add=machine');
    expect(
      await screen.findByText(/Today your chats run on this installation's cloud machines/)
    ).toBeVisible();
  });

  it('says nothing about it when the pool is already in use', async () => {
    renderPage('/nodes?add=machine');
    await waitFor(() => expect(mocks.fetchUserDefaultCapacityPools).toHaveBeenCalled());
    expect(await screen.findByLabelText('Name')).toBeInTheDocument();
    expect(screen.queryByText(/Today your chats/)).toBeNull();
  });

  it('shows why the server refused', async () => {
    const user = userEvent.setup();
    mocks.createMachineJoinCode.mockRejectedValue(new Error('Too many attempts.'));
    renderPage('/nodes?add=machine');
    await getCommand(user);
    expect(await screen.findByText('Too many attempts.')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Attic');
  });

  it('explains the limit, and does not count a machine that is being removed', async () => {
    server.maxMachines = 1;
    server.machines = [machine()];
    const { unmount } = renderPage('/nodes?add=machine');
    expect(await screen.findByText(/You have 1 of 1 machines/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Name')).toBeNull();
    unmount();

    server.machines = [
      machine({ status: 'destroying' }),
      // A command that was not used yet is not a machine.
      machine({ id: 'join-2', nodeId: null, status: null }),
    ];
    renderPage('/nodes?add=machine');
    expect(await screen.findByLabelText('Name')).toBeInTheDocument();
    await screen.findByRole('option', { name: 'Your chats in Website' });
    expect(screen.queryByText(/of 1 machines/)).toBeNull();
  });

  it('is not offered when an admin has turned it off', async () => {
    server.registrationEnabled = false;
    const { unmount } = renderPage();
    expect(await screen.findByText('No nodes yet')).toBeInTheDocument();
    await waitFor(() => expect(mocks.listMachines).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Add a machine' })).toBeNull();
    unmount();

    renderPage('/nodes?add=machine');
    expect(await screen.findByText(/An admin has turned off/)).toBeInTheDocument();
  });
});

describe('a machine in the list', () => {
  it('reads as offline, not as an unhealthy server', async () => {
    server.machines = [machine({ healthStatus: 'unhealthy' })];
    mocks.listNodes.mockResolvedValue([
      ownNode({
        healthStatus: 'unhealthy',
        lastHeartbeatAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      }),
    ]);
    renderPage();
    const pane = await screen.findByRole('article', { name: /Attic/ });
    expect(within(pane).getByText('Offline')).toBeInTheDocument();
    expect(await within(pane).findByText(/last heard from 3h ago · All your chats/)).toBeVisible();
    expect(within(pane).queryByText(/Running|Unhealthy|Type unknown/)).toBeNull();
  });

  it('is removed after a confirmation, and then says how to clean up the machine itself', async () => {
    const user = userEvent.setup();
    server.machines = [machine()];
    mocks.listNodes.mockResolvedValue([ownNode()]);
    mocks.deleteNode.mockRejectedValueOnce(new Error('Could not reach SAM.'));
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Actions for Attic' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    const dialog = await screen.findByRole('dialog');
    expect(mocks.deleteNode).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Remove machine' }));
    expect(await within(dialog).findByText('Could not reach SAM.')).toBeInTheDocument();
    expect(screen.queryByText(/machine uninstall/)).toBeNull();

    await user.click(within(dialog).getByRole('button', { name: 'Remove machine' }));
    expect(await screen.findByText('sudo /opt/sam/bin/vm-agent machine uninstall')).toBeVisible();
    expect(mocks.deleteNode).toHaveBeenLastCalledWith('node-1');
    expect(screen.getByText(/is removed\./)).toHaveFocus();
    expect(screen.queryByRole('dialog')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/machine uninstall/)).toBeNull();
  });

  it('can be removed while it has not finished joining', async () => {
    const user = userEvent.setup();
    server.machines = [machine({ status: 'creating', lastHeartbeatAt: null })];
    mocks.listNodes.mockResolvedValue([ownNode({ status: 'creating' })]);
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Actions for Attic' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('shows the clean-up command after a removal on the machine page', async () => {
    const user = userEvent.setup();
    renderPage({ pathname: '/nodes', state: { removedMachine: 'Attic' } });
    expect(await screen.findByText('sudo /opt/sam/bin/vm-agent machine uninstall')).toBeVisible();
    // Dismissing it leaves a form that was opened since alone.
    await user.click(await screen.findByRole('button', { name: 'Add a machine' }));
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/machine uninstall/)).toBeNull();
    expect(screen.getByLabelText('Name')).toBeInTheDocument();
  });
});
