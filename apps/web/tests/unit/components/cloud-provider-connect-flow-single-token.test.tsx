import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createCredential: vi.fn(),
  saveProjectCloudCredential: vi.fn(),
}));

vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api')>()),
  createCredential: mocks.createCredential,
  saveProjectCloudCredential: mocks.saveProjectCloudCredential,
}));

vi.mock('../../../src/hooks/useToast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    addToast: vi.fn(),
  }),
}));

import { CloudProviderConnectFlow } from '../../../src/components/CloudProviderConnectFlow';

describe.each([
  { name: 'DigitalOcean', provider: 'digitalocean' },
  { name: 'Vultr', provider: 'vultr' },
] as const)('CloudProviderConnectFlow — $name', ({ name, provider }) => {
  const token = `${provider}-pat-xyz`;
  const tokenLabel = new RegExp(`${name} API key`, 'i');

  function selectProvider() {
    // The accessible name also contains the provider description.
    fireEvent.click(screen.getByRole('button', { name: new RegExp(name) }));
  }

  function fillToken(value: string = token) {
    fireEvent.change(screen.getByLabelText(tokenLabel), { target: { value } });
  }

  const onConnected = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createCredential.mockResolvedValue({});
    mocks.saveProjectCloudCredential.mockResolvedValue({});
  });

  it('renders a single token field when the provider is selected', () => {
    render(<CloudProviderConnectFlow onConnected={onConnected} />);

    selectProvider();

    expect(screen.getByLabelText(tokenLabel)).toBeInTheDocument();
    expect(screen.queryByLabelText(/WIF pool ID/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/GCP project ID/i)).not.toBeInTheDocument();

    expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled();
    fillToken();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled();
  });

  it('connect mode: submits a token payload via createCredential (never a GCP object)', async () => {
    render(<CloudProviderConnectFlow onConnected={onConnected} />);

    selectProvider();
    fillToken(token);
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    await waitFor(() => {
      expect(mocks.createCredential).toHaveBeenCalledWith({ provider, token });
    });

    // Guard against a GCP-fallthrough refactor: the payload must NOT carry GCP/Scaleway fields.
    const payload = mocks.createCredential.mock.calls[0][0];
    expect(payload).not.toHaveProperty('gcpProjectId');
    expect(payload).not.toHaveProperty('wifPoolId');
    expect(payload).not.toHaveProperty('secretKey');

    // Connect mode goes through createCredential, never the project-scoped endpoint.
    expect(mocks.saveProjectCloudCredential).not.toHaveBeenCalled();
    expect(onConnected).toHaveBeenCalled();
  });

  it('project-override mode: submits the token payload via saveProjectCloudCredential', async () => {
    render(<CloudProviderConnectFlow projectId="proj-123" onConnected={onConnected} />);

    selectProvider();
    fillToken(`${provider}-pat-project`);
    // projectId makes mode default to 'project-override' → the action verb is "Save override".
    fireEvent.click(screen.getByRole('button', { name: 'Save override' }));

    await waitFor(() => {
      expect(mocks.saveProjectCloudCredential).toHaveBeenCalledWith('proj-123', {
        provider,
        token: `${provider}-pat-project`,
      });
    });

    const payload = mocks.saveProjectCloudCredential.mock.calls[0][1];
    expect(payload).not.toHaveProperty('gcpProjectId');
    expect(payload).not.toHaveProperty('secretKey');

    expect(mocks.createCredential).not.toHaveBeenCalled();
    expect(onConnected).toHaveBeenCalled();
  });
});
