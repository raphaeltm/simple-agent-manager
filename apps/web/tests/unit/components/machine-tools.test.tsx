/** The tools on the page of a person's own machine, against a server that behaves like the real one. */
import type {
  Machine,
  MachinesResponse,
  MachineTool,
  MachineToolUpdate,
  NodeResponse,
} from '@simple-agent-manager/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithQuery } from '../../test-utils/query-test-utils';

const mocks = vi.hoisted(() => ({
  listMachines: vi.fn(),
  requestMachineToolUpdate: vi.fn(),
  verifyTotp: vi.fn(),
  methods: { totp: true, passkey: false, recoveryCode: true },
}));
vi.mock('../../../src/components/AuthProvider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'user@example.com', name: 'Test User' } }),
}));
vi.mock('../../../src/lib/api/machines', () => ({
  listMachines: mocks.listMachines,
  requestMachineToolUpdate: mocks.requestMachineToolUpdate,
}));
vi.mock('../../../src/lib/api/two-factor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api/two-factor')>()),
  getTwoFactorChallenge: async () => ({
    pending: false,
    methods: mocks.methods,
  }),
  verifyTotp: mocks.verifyTotp,
}));
vi.mock('../../../src/lib/poll-intervals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/poll-intervals')>()),
  MACHINE_TOOL_UPDATE_POLL_MS: 20,
  NODE_DETAIL_POLL_MS: 20,
}));

import { MachineTools } from '../../../src/components/machine/MachineTools';
import { ToastProvider } from '../../../src/hooks/useToast';
import { ApiClientError } from '../../../src/lib/api/client';
import { updateNews } from '../../../src/lib/machine-tools';

const docker: MachineTool = {
  id: 'docker',
  version: '27.3.1',
  latest: '29.1.2',
  old: true,
  canUpdate: true,
};
const lastUpdate = (overrides: Partial<MachineToolUpdate> = {}): MachineToolUpdate => ({
  id: 'u-1',
  tool: 'docker',
  status: 'succeeded',
  fromVersion: '27.3.1',
  toVersion: '29.1.2',
  problem: null,
  packages: [],
  requestedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  ...overrides,
});

/** What the server knows; `proved` is whether the person just used their second factor. */
let machine: Machine;
let terms: MachinesResponse['toolUpdates'];
let proved: boolean;
let node: NodeResponse;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.methods = { totp: true, passkey: false, recoveryCode: true };
  terms = { enabled: true, secondFactor: true, waitHours: 24, waitUntil: null };
  proved = false;
  node = {
    id: 'node-1',
    status: 'running',
    healthStatus: 'healthy',
    nodeClass: 'user-owned',
    lastHeartbeatAt: new Date().toISOString(),
  } as NodeResponse;
  machine = {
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
    tools: [docker],
    toolUpdate: null,
    lock: null,
    lockSetupId: null,
  };
  mocks.listMachines.mockImplementation(async () => ({
    machines: [machine],
    toolUpdates: terms,
    registrationEnabled: true,
    maxMachines: 5,
    poolProjects: [],
  }));
  mocks.verifyTotp.mockImplementation(async () => {
    proved = true;
  });
  mocks.requestMachineToolUpdate.mockImplementation(async () => {
    if (!proved) {
      throw new ApiClientError('SECOND_FACTOR_STEP_UP_REQUIRED', 'Verify again', 403);
    }
    proved = false;
    machine = {
      ...machine,
      toolUpdate: lastUpdate({ status: 'requested', toVersion: null, finishedAt: null }),
    };
  });
});

const show = (openChats = 0) =>
  renderWithQuery(
    <MemoryRouter>
      <ToastProvider>
        <MachineTools node={node} openChats={openChats} />
      </ToastProvider>
    </MemoryRouter>
  );
const updateButton = () => screen.findByRole('button', { name: 'Update Docker' });
async function prove(user: ReturnType<typeof userEvent.setup>, code?: HTMLElement) {
  await user.type(code ?? (await screen.findByLabelText(/code/i)), '123456');
  const verify = screen.queryByRole('button', { name: /verify|confirm|continue/i });
  if (verify) await user.click(verify);
}
async function askAndAccept(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await updateButton());
  const dialog = screen.getByRole('dialog');
  await user.click(within(dialog).getByRole('button', { name: 'Update' }));
}

describe('updating a tool', () => {
  it('goes from the button, over the second factor, to the result without a reload', async () => {
    const user = userEvent.setup();
    show(2);
    expect(await screen.findByText('27.3.1')).toBeInTheDocument();
    expect(screen.getByText('Old')).toBeInTheDocument();
    expect(screen.getByText(/Version 29.1.2 is available/)).toBeInTheDocument();

    await user.click(await updateButton());
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Update Docker on Attic?');
    expect(dialog).toHaveTextContent('The 2 chats that are open on this machine stop working');
    expect(dialog).toHaveTextContent('but not from the people who run this SAM installation');
    expect(mocks.requestMachineToolUpdate).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Update' }));

    // The second factor comes before SAM hears of the update, also if it was used a moment ago.
    const code = await screen.findByLabelText(/code/i);
    expect(mocks.requestMachineToolUpdate).not.toHaveBeenCalled();
    await prove(user, code);
    expect(await screen.findByText(/Waiting for the machine to pick it up/)).toBeInTheDocument();
    expect(mocks.requestMachineToolUpdate.mock.calls).toEqual([['node-1', { tool: 'docker' }]]);
    expect(screen.getByRole('button', { name: 'Updating…' })).toBeDisabled();

    machine = { ...machine, toolUpdate: lastUpdate({ status: 'running', finishedAt: null }) };
    expect(await screen.findByText(/The machine is updating Docker/)).toBeInTheDocument();
    machine = {
      ...machine,
      tools: [{ ...docker, version: '29.1.2', latest: null, old: false }],
      toolUpdate: lastUpdate(),
    };
    expect(await screen.findByText(/Docker was updated from 27.3.1 to 29.1.2/)).toBeInTheDocument();
    expect(screen.queryByText('Old')).not.toBeInTheDocument();
    expect(await updateButton()).toBeEnabled();
  });

  it('does nothing when the person closes the second factor', async () => {
    const user = userEvent.setup();
    show();
    await askAndAccept(user);
    await screen.findByLabelText(/code/i);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(async () => expect(await updateButton()).toBeEnabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(mocks.requestMachineToolUpdate).not.toHaveBeenCalled();
    expect(machine.toolUpdate).toBeNull();
  });

  it('sends a person without a second factor to the page that sets it up', async () => {
    terms = { ...terms, secondFactor: false };
    show();
    expect(await screen.findByRole('link', { name: 'Set it up' })).toHaveAttribute(
      'href',
      '/settings/security'
    );
    expect(screen.getByText(/start to work 24 hours later/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('says so when the second factor was removed in another tab', async () => {
    const user = userEvent.setup();
    show();
    await updateButton();
    mocks.methods = { totp: false, passkey: false, recoveryCode: false };
    mocks.requestMachineToolUpdate.mockRejectedValue(
      new ApiClientError('SECOND_FACTOR_SETUP_REQUIRED', 'Set up a second factor first', 403)
    );
    await askAndAccept(user);
    expect(await screen.findByRole('link', { name: /set (it )?up/i })).toHaveAttribute(
      'href',
      '/settings/security'
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mocks.requestMachineToolUpdate).toHaveBeenCalledTimes(1);
  });

  it('says until when a new second factor cannot be used, and offers the button after that', async () => {
    terms = { ...terms, waitUntil: '2026-12-29T10:00:00.000Z' };
    show();
    expect(await screen.findByText(/changed a short time ago.*Dec 29, 2026/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    terms = { ...terms, waitUntil: null };
    expect(await updateButton()).toBeEnabled();
  });

  it('shows why the server refused', async () => {
    mocks.requestMachineToolUpdate.mockRejectedValue(
      new ApiClientError('CONFLICT', 'An update already runs on this machine.', 409)
    );
    const user = userEvent.setup();
    show();
    await askAndAccept(user);
    await prove(user);
    expect(await screen.findByText('An update already runs on this machine.')).toBeInTheDocument();
    // The one it speaks of appears, and says more.
    machine = {
      ...machine,
      toolUpdate: lastUpdate({ status: 'running', toVersion: null, finishedAt: null }),
    };
    expect(await screen.findByText(/The machine is updating Docker/)).toBeInTheDocument();
    expect(screen.queryByText('An update already runs on this machine.')).not.toBeInTheDocument();
  });

  it('is not possible while the machine is offline', async () => {
    node = { ...node, healthStatus: 'unhealthy' };
    machine = { ...machine, toolUpdate: lastUpdate({ status: 'requested', finishedAt: null }) };
    show();
    expect(await screen.findByText(/The machine is offline.*expires/)).toBeInTheDocument();
    machine = { ...machine, toolUpdate: null };
    expect(await screen.findByRole('button', { name: 'Machine is offline' })).toBeDisabled();
  });
});

describe('what the page says about tools', () => {
  it.each([
    [{ ...docker, canUpdate: false }, /the way it was installed/],
    [
      { id: 'macos', version: '15.1', latest: null, old: false, canUpdate: false },
      /System Settings/,
    ],
    [
      { id: 'xcode', version: '26.1', latest: null, old: false, canUpdate: false },
      /Apple’s latest Xcode release is not known yet/,
    ],
  ])('says how to update %j by hand, without a button', async (tool, text) => {
    machine = { ...machine, tools: [tool] };
    show();
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('says so when the installation does not allow updates', async () => {
    terms = { ...terms, enabled: false };
    machine = { ...machine, tools: [{ ...docker, canUpdate: false }] };
    show();
    expect(await screen.findByText(/turned off on this installation/)).toBeInTheDocument();
  });

  it('shows nothing until the machine has named its tools', async () => {
    machine = { ...machine, tools: null };
    const { container } = show();
    await waitFor(() => expect(mocks.listMachines.mock.calls.length).toBeGreaterThan(2));
    expect(container.textContent).toBe('');
    machine = { ...machine, tools: [docker] };
    expect(await screen.findByText('Your tools')).toBeInTheDocument();
  });

  it.each([
    [{ status: 'current' }, /has the newest Docker/],
    [{ fromVersion: '29.1.2' }, /with a fix. Its version is still 29.1.2/],
    [{ status: 'expired' }, /did not pick up the update/],
    [{ status: 'lost' }, /never said how it ended/],
    [
      { status: 'failed', problem: 'held', packages: ['docker-ce'] },
      /set to stay at their version.*docker-ce/,
    ],
    [{ status: 'failed', problem: 'other_packages', packages: ['curl'] }, /do not belong.*curl/],
    [{ status: 'failed', problem: 'unfinished_packages' }, /dpkg --configure -a/],
    [{ status: 'failed', problem: 'sources_unreachable' }, /package sources/],
    [{ status: 'failed', problem: 'package_manager' }, /journalctl -u sam-tool-update/],
    [{ status: 'failed', problem: 'tool_silent' }, /does not answer/],
    [{ status: 'failed', problem: 'interrupted' }, /cut off/],
    [{ status: 'failed', problem: 'locked' }, /lock on the machine did not accept/],
    [{ status: 'failed', problem: 'unknown_tool' }, /cannot update Docker/],
    [{ status: 'failed', problem: 'not_updatable' }, /cannot update Docker/],
    [{ status: 'failed', problem: 'a_word_from_a_newer_machine' }, /failed on the machine/],
  ] as [Partial<MachineToolUpdate>, RegExp][])('explains %j', async (update, text) => {
    machine = { ...machine, toolUpdate: lastUpdate(update) };
    show();
    expect(await screen.findByText(text)).toBeInTheDocument();
  });
});

describe('the Docker of a Mac', () => {
  const macDocker = (state: 'on' | 'off'): MachineTool => ({
    id: 'docker',
    version: 'unknown',
    latest: null,
    old: false,
    canUpdate: false,
    switch: state,
  });
  beforeEach(() => {
    machine = { ...machine, os: 'darwin', tools: [macDocker('off')] };
    mocks.requestMachineToolUpdate.mockImplementation(async (_node, { tool }) => {
      if (!proved) {
        throw new ApiClientError('SECOND_FACTOR_STEP_UP_REQUIRED', 'Verify again', 403);
      }
      proved = false;
      machine = {
        ...machine,
        toolUpdate: lastUpdate({
          id: `u-${tool}`,
          tool,
          status: 'running',
          fromVersion: null,
          toVersion: null,
          finishedAt: null,
        }),
      };
    });
  });

  it('is turned on and off again, each time explained and confirmed', async () => {
    const user = userEvent.setup();
    show(1);
    await user.click(await screen.findByRole('button', { name: 'Turn on Docker' }));
    let dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Turn on Docker on Attic?');
    expect(dialog).toHaveTextContent('one chat can change the project files of another');
    expect(dialog).toHaveTextContent('get at the accounts that chat is signed in to');
    await user.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    const code = await screen.findByLabelText(/code/i);
    expect(mocks.requestMachineToolUpdate).not.toHaveBeenCalled();
    await prove(user, code);
    expect(await screen.findByText(/downloading and starting Docker/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Turning on…' })).toBeDisabled();
    machine = {
      ...machine,
      tools: [macDocker('on')],
      toolUpdate: lastUpdate({ id: 'u-docker-on', tool: 'docker-on' }),
    };
    expect(await screen.findByText(/^Docker is on\./)).toBeInTheDocument();
    expect(screen.getByText('On')).toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: 'Turn off Docker' }));
    dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('deletes all containers, images and volumes');
    await user.click(within(dialog).getByRole('button', { name: 'Turn off and delete' }));
    await prove(user);
    expect(await screen.findByRole('button', { name: 'Turning off…' })).toBeDisabled();
    expect(mocks.requestMachineToolUpdate.mock.calls).toEqual([
      ['node-1', { tool: 'docker-on' }],
      ['node-1', { tool: 'docker-off' }],
    ]);
  });

  it('is not turned on by a person who closes the explanation', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole('button', { name: 'Turn on Docker' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mocks.requestMachineToolUpdate).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Turn on Docker' })).toBeEnabled();
  });

  it.each([
    [{ secondFactor: false }, /need two-factor authentication/],
    [{ waitUntil: '2026-12-29T10:00:00.000Z' }, /changed a short time ago/],
    [{ enabled: false }, /only on the Mac itself/],
  ])('gives the command when the page may not switch it: %j', async (change, why) => {
    terms = { ...terms, ...change };
    show();
    expect(await screen.findByText(why)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Turn on Docker/ })).not.toBeInTheDocument();
    expect(screen.getByText('sudo /opt/sam/bin/vm-agent machine docker on')).toBeInTheDocument();
  });

  it('offers the lock, and has it say what it covers', async () => {
    machine = { ...machine, lock: { state: 'off', passkeys: [], nonce: null } };
    show();
    expect(await screen.findByText('Machine lock')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add a passkey' })).toBeEnabled();
  });

  it('forgets a result that the command on the Mac has undone', async () => {
    machine = {
      ...machine,
      tools: [macDocker('on')],
      toolUpdate: lastUpdate({ tool: 'docker-on' }),
    };
    show();
    expect(await screen.findByText(/^Docker is on\./)).toBeInTheDocument();
    machine = { ...machine, tools: [macDocker('off')] };
    expect(await screen.findByText('Off')).toBeInTheDocument();
    expect(screen.queryByText(/^Docker is on\./)).not.toBeInTheDocument();
  });

  it.each([
    { status: 'failed', problem: 'not_started' },
    { status: 'expired' },
    { status: 'lost' },
  ])('forgets %j once the command on the Mac turned it on', async (update) => {
    const toolUpdate = lastUpdate({ tool: 'docker-on', ...update } as Partial<MachineToolUpdate>);
    machine = { ...machine, toolUpdate };
    show();
    const said = await screen.findByText(updateNews(toolUpdate).text);
    machine = { ...machine, tools: [macDocker('on')] };
    expect(await screen.findByText('On')).toBeInTheDocument();
    expect(said).not.toBeInTheDocument();
  });

  it('offers to turn it off again when a part of it is left', async () => {
    machine = {
      ...machine,
      tools: [macDocker('on')], // so the Mac says until all of it is gone
      toolUpdate: lastUpdate({ tool: 'docker-off', status: 'failed', problem: 'not_removed' }),
    };
    show();
    expect(
      await screen.findByText(/could not remove Docker completely.*machine docker off/)
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Turn off Docker' })).toBeEnabled();
  });

  it('is not offered while the Mac cannot read its lock', async () => {
    machine = { ...machine, lock: { state: 'broken', passkeys: [], nonce: null } };
    show();
    expect(await screen.findByText(/cannot read its lock/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Turn on Docker/ })).not.toBeInTheDocument();
  });

  it('offers no lock where an administrator turned changes from here off', async () => {
    terms = { ...terms, enabled: false };
    machine = { ...machine, lock: { state: 'off', passkeys: [], nonce: null } };
    show();
    expect(await screen.findByText(/only on the Mac itself/)).toBeInTheDocument();
    expect(screen.queryByText('Machine lock')).not.toBeInTheDocument();
  });

  it.each([
    [{ status: 'expired' }, /did not pick up the request/],
    [{ status: 'lost' }, /never said how that ended/],
    [{ status: 'failed', problem: 'not_downloaded' }, /could not download Docker, so it stays off/],
    [{ status: 'failed', problem: 'not_started' }, /did not start.*machine\.log/],
    [{ status: 'failed', problem: 'interrupted' }, /Turning Docker on was cut off/],
    [{ status: 'failed', problem: 'locked' }, /lock on the machine did not accept/],
    [{ status: 'failed', problem: 'unknown_tool' }, /version of SAM on the Mac/],
    [{ status: 'failed', problem: 'a_word_from_a_newer_machine' }, /on failed on the Mac/],
  ] as [Partial<MachineToolUpdate>, RegExp][])('explains %j', async (update, text) => {
    machine = { ...machine, toolUpdate: lastUpdate({ tool: 'docker-on', ...update }) };
    show();
    expect(await screen.findByText(text)).toBeInTheDocument();
  });
});

describe('Apple updates are information only', () => {
  it('shows both OS targets and useful FileVault guidance without an update control', async () => {
    machine = {
      ...machine,
      os: 'darwin',
      tools: [
        {
          id: 'macos',
          version: '26.7.4',
          latest: null,
          old: false,
          canUpdate: true,
          checkStatus: 'available',
          fileVault: 'on',
          osUpdates: [
            { version: '27.3', restartRequired: true, sizeKB: 9000000 },
            { version: '26.7.5' },
          ],
        },
      ],
    };
    const user = userEvent.setup();
    show(2);
    expect(await screen.findByText(/macOS 27.3 — major upgrade/)).toHaveTextContent(
      'Restart required'
    );
    expect(screen.getByText(/macOS 26.7.5 — update/)).toHaveTextContent(
      'Restart requirement unknown'
    );
    expect(screen.getByText(/FileVault is on/)).toHaveTextContent('may stay offline');
    await user.click(screen.getByText('How to update macOS'));
    expect(screen.getByText(/Back up your Mac/)).toBeVisible();
    expect(screen.getByText(/A restart interrupts every chat/)).toBeVisible();
    expect(
      screen.getByText(/never asks for or uses your Mac or Apple Account credentials/)
    ).toBeVisible();
    expect(screen.getByText(/device management service/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Apple’s macOS update instructions' })).toHaveAttribute(
      'href',
      'https://support.apple.com/108382'
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(mocks.requestMachineToolUpdate).not.toHaveBeenCalled();
  });

  it('shows the published Xcode requirement separately from a machine-specific offer and explains CLT', async () => {
    machine = {
      ...machine,
      os: 'darwin',
      tools: [
        {
          id: 'xcode',
          version: 'unknown',
          latest: '27.3',
          old: false,
          canUpdate: false,
          selection: 'command_line_tools',
          checkStatus: 'available',
          minimumOS: '26.6',
        },
      ],
    };
    const user = userEvent.setup();
    show();
    expect(await screen.findByText(/Apple publishes Xcode 27.3/)).toHaveTextContent(
      'requires macOS 26.6 or later'
    );
    expect(screen.getByText(/Only Command Line Tools are selected/)).toBeVisible();
    await user.click(screen.getByText('How to update Xcode'));
    expect(screen.getByText(/download a separate version/)).toBeVisible();
    expect(screen.getByText(/Full Xcode includes Apple’s iOS SDK/)).toBeVisible();
    expect(screen.getByText(/Docker is not required on a Mac/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Xcode compatibility' })).toHaveAttribute(
      'href',
      'https://developer.apple.com/support/xcode/'
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it.each(['unknown', 'failed', undefined] as const)(
    'does not turn a %s Apple scan into current',
    async (checkStatus) => {
      machine = {
        ...machine,
        tools: [
          {
            id: 'macos',
            version: '26.7.4',
            latest: null,
            old: false,
            canUpdate: false,
            checkStatus,
          },
        ],
      };
      show();
      expect(
        await screen.findByText(
          checkStatus === 'failed'
            ? /Could not check macOS updates/
            : /Available macOS versions are not known/
        )
      ).toBeVisible();
      expect(screen.queryByText(/Apple found no macOS update/)).not.toBeInTheDocument();
    }
  );
});
