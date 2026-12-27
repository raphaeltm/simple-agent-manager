import { screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithQuery } from '../../test-utils/query-test-utils';

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  project: vi.fn(),
  listMachines: vi.fn(),
}));
vi.mock('../../../src/hooks/useQueryScope', () => ({ useQueryScope: () => 'user-1' }));
vi.mock('../../../src/lib/api/machines', () => ({ listMachines: mocks.listMachines }));
vi.mock('../../../src/lib/api/capacity-pools', () => ({
  fetchUserDefaultCapacityPools: mocks.user,
  fetchProjectDefaultCapacityPools: mocks.project,
  fetchInstallationDefaultCapacityPools: vi.fn(),
}));

import { EffectivePoolSummary } from '../../../src/components/hardware/EffectivePoolSummary';

const pool = (scope: string, state = 'configured-empty') => ({
  effectiveSummary: {
    scope,
    state,
    strategy: 'pack',
    exhaustionPolicy: 'queue',
    availableCandidateCount: 0,
  },
});
const machines = (...list: Array<{ poolScope: string; projectId?: string }>) => ({
  machines: list.map((entry, index) => ({ id: `j${index}`, nodeId: `n${index}`, ...entry })),
});

describe('EffectivePoolSummary', () => {
  beforeEach(() => vi.clearAllMocks());

  it("names the person's own machines instead of calling their pool empty", async () => {
    mocks.project.mockResolvedValue(pool('project'));
    mocks.listMachines.mockResolvedValue(machines({ poolScope: 'project', projectId: 'p1' }));
    renderWithQuery(<EffectivePoolSummary projectId="p1" />);
    expect(await screen.findByText('Project pool · Your own machines')).toBeInTheDocument();
    expect(screen.queryByText(/When full|Strategy/)).toBeNull();
  });

  it('follows a project to the personal pool that serves it', async () => {
    mocks.project.mockResolvedValue(pool('user'));
    mocks.listMachines.mockResolvedValue(machines({ poolScope: 'user' }));
    renderWithQuery(<EffectivePoolSummary projectId="p1" />);
    expect(await screen.findByText('Personal pool · Your own machines')).toBeInTheDocument();
  });

  it('control: an empty pool is still called empty, whatever is in another pool', async () => {
    mocks.user.mockResolvedValue(pool('user'));
    mocks.listMachines.mockResolvedValue(machines({ poolScope: 'project', projectId: 'p1' }));
    renderWithQuery(<EffectivePoolSummary />);
    expect(
      await screen.findByText('Personal pool · Empty — no eligible offerings')
    ).toBeInTheDocument();
    expect(screen.getByText('When full: wait for capacity')).toBeInTheDocument();
  });

  it('does not ask about machines for a pool with offerings', async () => {
    mocks.user.mockResolvedValue(pool('installation', 'configured-ready'));
    renderWithQuery(<EffectivePoolSummary />);
    expect(await screen.findByText('Installation-funded pool · Available')).toBeInTheDocument();
    expect(mocks.listMachines).not.toHaveBeenCalled();
  });

  it('says so when the pool cannot be read', async () => {
    mocks.user.mockRejectedValue(new Error('no'));
    renderWithQuery(<EffectivePoolSummary />);
    expect(await screen.findByText('Compute pool details unavailable')).toBeInTheDocument();
  });
});
