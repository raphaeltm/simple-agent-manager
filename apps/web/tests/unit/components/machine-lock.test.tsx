/** The lock on the page of a person's own machine. Only the browser's passkey prompt and SAM are fakes. */
import type {
  Machine,
  MachineLock,
  MachineLockAnswer,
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
  sendLockPasskey: vi.fn(),
  verifyTotp: vi.fn(),
  startRegistration: vi.fn(),
  startAuthentication: vi.fn(),
  answerMs: 60_000,
}));
vi.mock('../../../src/components/AuthProvider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'user@example.com', name: 'Test User' } }),
}));
vi.mock('../../../src/lib/api/machines', () => ({
  listMachines: mocks.listMachines,
  requestMachineToolUpdate: mocks.requestMachineToolUpdate,
  sendLockPasskey: mocks.sendLockPasskey,
}));
vi.mock('../../../src/lib/api/two-factor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api/two-factor')>()),
  getTwoFactorChallenge: async () => ({
    pending: false,
    methods: { totp: true, passkey: false, recoveryCode: true },
  }),
  verifyTotp: mocks.verifyTotp,
}));
vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: mocks.startRegistration,
  startAuthentication: mocks.startAuthentication,
}));
vi.mock('../../../src/lib/poll-intervals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/poll-intervals')>()),
  MACHINE_TOOL_UPDATE_POLL_MS: 20,
  NODE_DETAIL_POLL_MS: 20,
  get MACHINE_LOCK_ANSWER_MS() {
    return mocks.answerMs;
  },
}));

import { MachineLock as MachineLockSection } from '../../../src/components/machine/MachineLock';
import { MachineTools } from '../../../src/components/machine/MachineTools';
import { ToastProvider } from '../../../src/hooks/useToast';
import { ApiClientError } from '../../../src/lib/api/client';
import { lockSetupHash, lockSetupId, updateChallenge } from '../../../src/lib/machine-lock';

/** What the library throws when the browser refuses. It is no DOMException itself. */
const { WebAuthnError } =
  await vi.importActual<typeof import('@simplewebauthn/browser')>('@simplewebauthn/browser');
const refusedBy = (name: string) =>
  new WebAuthnError({
    message: 'The operation either timed out or was not allowed.',
    code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY',
    cause: new DOMException('no', name),
  });

const CODE = '0123-4567-89AB-CDEF';
const OFF: MachineLock = { state: 'off', passkeys: [], nonce: null };
const ON: MachineLock = {
  state: 'on',
  passkeys: [{ id: 'key-1', name: 'My phone', addedAt: '2026-12-28T10:00:00Z' }],
  nonce: 'nonce-1',
};
const node = {
  id: 'node-1',
  status: 'running',
  healthStatus: 'healthy',
  nodeClass: 'user-owned',
  lastHeartbeatAt: new Date().toISOString(),
} as NodeResponse;

let machine: Machine;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.answerMs = 60_000;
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
    tools: [{ id: 'docker', version: '27.3.1', latest: '29.1.2', old: true, canUpdate: true }],
    toolUpdate: null,
    lock: OFF,
    lockSetupHash: null,
  };
  mocks.listMachines.mockImplementation(async () => ({
    machines: [machine],
    toolUpdates: { enabled: true, secondFactor: true, waitHours: 24, waitUntil: null },
    registrationEnabled: true,
    maxMachines: 5,
    poolProjects: [],
  }));
  mocks.verifyTotp.mockResolvedValue(undefined);
  mocks.requestMachineToolUpdate.mockResolvedValue(undefined);
  mocks.startRegistration.mockResolvedValue({
    id: 'key-1',
    response: { publicKey: 'cHVibGlj', publicKeyAlgorithm: -7 },
  });
  mocks.startAuthentication.mockResolvedValue({
    id: 'key-1',
    response: { authenticatorData: 'YXV0aA', clientDataJSON: 'Y2xp', signature: 'c2ln' },
  });
  mocks.sendLockPasskey.mockResolvedValue(undefined);
});

const show = () =>
  renderWithQuery(
    <MemoryRouter>
      <ToastProvider>
        <MachineTools node={node} openChats={0} />
      </ToastProvider>
    </MemoryRouter>
  );
async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: /^Add a(nother)? passkey$/ }));
  return within(screen.getByRole('dialog'));
}
async function create(user: ReturnType<typeof userEvent.setup>, code = CODE, name?: string) {
  const dialog = await openDialog(user);
  await user.type(dialog.getByLabelText('Code from the machine'), code);
  if (name) await user.type(dialog.getByLabelText(/^Name of the passkey/), name);
  await user.click(dialog.getByRole('button', { name: 'Create passkey' }));
  return dialog;
}

describe('adding a passkey', () => {
  it('makes one for this machine only, sends it signed, and says when the machine has it', async () => {
    const user = userEvent.setup();
    machine.lockSetupHash = await lockSetupHash('0123456789ABCDEF');
    show();
    const dialog = await openDialog(user);
    expect(dialog.getByText('sudo /opt/sam/bin/vm-agent machine lock')).toBeInTheDocument();
    await user.type(dialog.getByLabelText('Code from the machine'), CODE.toLowerCase());
    await user.type(dialog.getByLabelText(/^Name of the passkey/), 'My phone');
    await user.click(dialog.getByRole('button', { name: 'Create passkey' }));

    await dialog.findByText(/The machine is checking the passkey/);
    expect(dialog.getByRole('button', { name: 'Close' })).toHaveFocus();
    const options = mocks.startRegistration.mock.calls[0]![0].optionsJSON;
    expect(options.authenticatorSelection.userVerification).toBe('required');
    expect(options.user).toMatchObject({ name: 'Lock of Attic' });
    // Not the account, whose passkey a new one would replace.
    expect(options.user.id).toMatch(/^[\w-]{43}$/);
    const [target, sent] = mocks.sendLockPasskey.mock.calls[0]! as [string, MachineLockAnswer];
    expect(target).toBe('node-1');
    expect(sent).toMatchObject({
      setupId: await lockSetupId('0123456789ABCDEF'),
      passkeyId: 'key-1',
      publicKey: 'cHVibGlj',
      algorithm: -7,
      name: 'My phone',
      mac: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    // The code stays in the browser.
    expect(JSON.stringify(mocks.sendLockPasskey.mock.calls)).not.toMatch(/0123-?4567/i);

    machine = { ...machine, lock: ON, lockSetupHash: null };
    expect(await dialog.findByText(/Done\. .*“My phone”/)).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Close' }));
    expect(await screen.findByText(/also needs “My phone”/)).toBeInTheDocument();
  });

  it.each([
    ['too short', '0123', true, /16 letters and digits/],
    ['of another set-up', '9999-4567-89AB-CDEF', true, /not the code that the machine shows/],
    ['while the machine does not wait', CODE, false, /not waiting for a passkey/],
  ])('makes no passkey for a code %s', async (_what, code, waits, text) => {
    const user = userEvent.setup();
    if (waits) machine.lockSetupHash = await lockSetupHash('0123456789ABCDEF');
    show();
    const dialog = await create(user, code);
    expect(await dialog.findByText(text)).toBeInTheDocument();
    expect(mocks.startRegistration).not.toHaveBeenCalled();
    const field = dialog.getByLabelText('Code from the machine');
    await waitFor(() => expect(field).toHaveFocus());
    expect(field).toHaveAccessibleDescription(text);
    expect(field).toBeInvalid();
    // Control: the right code counts.
    machine.lockSetupHash = await lockSetupHash('0123456789ABCDEF');
    await user.clear(dialog.getByLabelText('Code from the machine'));
    await user.type(dialog.getByLabelText('Code from the machine'), CODE);
    await user.click(dialog.getByRole('button', { name: 'Create passkey' }));
    await dialog.findByText(/The machine is checking the passkey/);
  });

  it.each([
    [
      'the prompt is closed',
      () => mocks.startRegistration.mockRejectedValue(refusedBy('NotAllowedError')),
      /prompt was closed/,
    ],
    [
      'the device has one already',
      () => mocks.startRegistration.mockRejectedValue(refusedBy('InvalidStateError')),
      /already has a passkey for this machine/,
    ],
    [
      'there is no connection',
      () => mocks.sendLockPasskey.mockRejectedValue(new TypeError('Failed to fetch')),
      /Could not reach SAM/,
    ],
    [
      'the kind of key is unknown to the machine',
      () =>
        mocks.startRegistration.mockResolvedValue({
          id: 'key-1',
          response: { publicKey: 'cHVibGlj', publicKeyAlgorithm: -8 },
        }),
      /does not work for a lock/,
    ],
    [
      'SAM refuses it',
      () => mocks.sendLockPasskey.mockRejectedValue(new ApiClientError('CONFLICT', 'Ran out', 409)),
      /Ran out/,
    ],
  ])('says so when %s', async (_what, fail, text) => {
    const user = userEvent.setup();
    machine.lockSetupHash = await lockSetupHash('0123456789ABCDEF');
    fail();
    show();
    const dialog = await create(user);
    expect(await dialog.findByText(text)).toBeInTheDocument();
    expect(dialog.queryByText(/The machine is checking/)).toBeNull();
    await waitFor(() =>
      expect(dialog.getByRole('button', { name: 'Create passkey' })).toHaveFocus()
    );
    expect(dialog.getByLabelText('Code from the machine')).toBeValid();
  });

  it('says when the machine has it, also if the answer of SAM got lost', async () => {
    const user = userEvent.setup();
    machine.lockSetupHash = await lockSetupHash('0123456789ABCDEF');
    mocks.sendLockPasskey.mockRejectedValue(new TypeError('Failed to fetch'));
    show();
    const dialog = await create(user, CODE, 'My phone');
    await dialog.findByText(/Could not reach SAM/);
    // Another passkey says nothing about this one.
    const other = { ...ON.passkeys[0]!, id: 'key-0' };
    machine = { ...machine, lock: { ...ON, passkeys: [other] }, lockSetupHash: null };
    const asked = mocks.listMachines.mock.calls.length;
    await waitFor(() => expect(mocks.listMachines.mock.calls.length).toBeGreaterThan(asked + 1));
    expect(dialog.getByText(/Could not reach SAM/)).toBeInTheDocument();
    machine = { ...machine, lock: { ...ON, passkeys: [other, ...ON.passkeys] } };
    expect(await dialog.findByText(/Done\. .*“My phone”/)).toBeInTheDocument();
    expect(dialog.queryByText(/Could not reach SAM/)).toBeNull();
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Close' })).toHaveFocus());
  });

  it('does not wait forever for a machine whose command ended', async () => {
    const user = userEvent.setup();
    mocks.answerMs = 50;
    machine.lockSetupHash = await lockSetupHash('0123456789ABCDEF');
    show();
    const dialog = await create(user);
    await user.click(await dialog.findByRole('button', { name: 'Try again' }));
    expect(dialog.getByLabelText('Code from the machine')).toHaveValue('');
    expect(dialog.queryByText(/not confirmed the passkey yet/)).toBeNull();

    // An answer that comes late still counts.
    await user.type(dialog.getByLabelText('Code from the machine'), CODE);
    await user.click(dialog.getByRole('button', { name: 'Create passkey' }));
    await dialog.findByText(/not confirmed the passkey yet/);
    machine = { ...machine, lock: ON };
    expect(await dialog.findByText(/Done\./)).toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('follows the machine only while the dialog is there', async () => {
    const onFollow = vi.fn();
    const { unmount } = renderWithQuery(
      <ToastProvider>
        <MachineLockSection
          machine={machine}
          nodeId="node-1"
          disabled={false}
          onFollow={onFollow}
        />
      </ToastProvider>
    );
    expect(onFollow).not.toHaveBeenCalled();
    await openDialog(userEvent.setup());
    expect(onFollow).toHaveBeenLastCalledWith(true);
    unmount();
    expect(onFollow).toHaveBeenLastCalledWith(false);
  });

  it('is possible for whoever runs the command, also when nothing can be updated now', async () => {
    machine.tools = [{ ...machine.tools![0]!, canUpdate: false }];
    machine.lockSetupHash = await lockSetupHash('0123456789ABCDEF');
    show();
    expect(await screen.findByRole('button', { name: 'Add a passkey' })).toBeInTheDocument();
  });

  it('never takes a passkey that the machine has already', async () => {
    const user = userEvent.setup();
    machine = { ...machine, lock: ON, lockSetupHash: await lockSetupHash('0123456789ABCDEF') };
    show();
    await create(user);
    await waitFor(() => expect(mocks.startRegistration).toHaveBeenCalled());
    expect(mocks.startRegistration.mock.calls[0]![0].optionsJSON.excludeCredentials).toEqual([
      { id: 'key-1', type: 'public-key' },
    ]);
  });
});

describe('updating a machine with a lock', () => {
  async function update(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: 'Update Docker' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(/You use the passkey of this machine first/)).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Update' }));
  }

  it('has its passkey sign this update, then asks for the second factor, then sends both', async () => {
    const user = userEvent.setup();
    machine.lock = ON;
    show();
    await update(user);
    const code = await screen.findByLabelText(/code/i);
    expect(mocks.startAuthentication.mock.calls[0]![0].optionsJSON).toEqual({
      challenge: updateChallenge('node-1', 'docker', 'nonce-1'),
      allowCredentials: [{ id: 'key-1', type: 'public-key' }],
      userVerification: 'required',
    });
    expect(mocks.requestMachineToolUpdate).not.toHaveBeenCalled();
    await user.type(code, '123456');
    const verify = screen.queryByRole('button', { name: /verify|confirm|continue/i });
    if (verify) await user.click(verify);
    await waitFor(() =>
      expect(mocks.requestMachineToolUpdate).toHaveBeenCalledExactlyOnceWith('node-1', {
        tool: 'docker',
        signature: {
          passkeyId: 'key-1',
          authenticatorData: 'YXV0aA',
          clientData: 'Y2xp',
          signature: 'c2ln',
        },
      })
    );
  });

  it('has its passkey sign what the switch of a Mac does, not just that it is Docker', async () => {
    const user = userEvent.setup();
    machine.lock = ON;
    machine.tools = [{ ...machine.tools![0]!, version: 'unknown', canUpdate: false, switch: 'on' }];
    show();
    await user.click(await screen.findByRole('button', { name: 'Turn off Docker' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Turn off and delete' }));
    await screen.findByLabelText(/code/i);
    expect(mocks.startAuthentication.mock.calls[0]![0].optionsJSON.challenge).toBe(
      updateChallenge('node-1', 'docker-off', 'nonce-1')
    );
  });

  it('asks for nothing more when the passkey prompt is closed', async () => {
    const user = userEvent.setup();
    machine.lock = ON;
    mocks.startAuthentication.mockRejectedValue(refusedBy('NotAllowedError'));
    show();
    await update(user);
    expect(await screen.findByText(/prompt was closed/)).toBeInTheDocument();
    expect(screen.queryByText(/Confirm it’s you/)).toBeNull();
    expect(mocks.requestMachineToolUpdate).not.toHaveBeenCalled();
  });
});

it('says how to remove a lock whose passkey is lost, and when no more fit', async () => {
  const passkeys = Array.from({ length: 5 }, (_, i) => ({ ...ON.passkeys[0]!, id: `key-${i}` }));
  machine.lock = { ...ON, passkeys };
  show();
  await userEvent.setup().click(await screen.findByText('Lost a passkey?'));
  expect(screen.getByText('sudo /opt/sam/bin/vm-agent machine unlock')).toBeVisible();
  expect(screen.getByText(/More passkeys do not fit/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Add another passkey' })).toBeNull();
});

it('offers no update while the machine cannot ask for its passkey', async () => {
  machine.lock = { ...ON, nonce: null };
  show();
  expect(await screen.findByText(/cannot ask for a passkey now/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Update Docker' })).toBeNull();
});

it('says how to repair a lock that the machine cannot read', async () => {
  machine.lock = { state: 'broken', passkeys: [], nonce: null };
  show();
  expect(await screen.findByText('sudo /opt/sam/bin/vm-agent machine unlock')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /passkey/ })).toBeNull();
  // The machine would refuse it.
  expect(screen.queryByRole('button', { name: 'Update Docker' })).toBeNull();
});

it('shows no lock where SAM updates nothing, or the machine says nothing about one', async () => {
  machine.lock = null;
  const { unmount } = show();
  expect(await screen.findByText('Docker')).toBeInTheDocument();
  expect(screen.queryByText('Machine lock')).toBeNull();
  unmount();
  machine.lock = OFF;
  machine.tools = [{ ...machine.tools![0]!, canUpdate: false }];
  show();
  expect(await screen.findByText('Docker')).toBeInTheDocument();
  expect(screen.queryByText('Machine lock')).toBeNull();
});
