import { describe, expect, it } from 'vitest';

import { hardwareRows, requestedResources } from '../../src/components/hardware/HardwareDetails';
import { parsePlacementDecision } from '../../src/components/hardware/PlacementDecisionSummary';

describe('hardware provenance at the public display boundary', () => {
  it('keeps measured hardware distinct from the native offering and never fills it from a legacy label', () => {
    expect(
      hardwareRows({
        vmSize: 'large',
        providerInstanceType: 'custom',
        providerInstanceVcpuCount: 16,
        observedProviderInstanceVcpuCount: 12,
        observedProviderInstanceMemoryMb: 30720,
      })
    ).toEqual([
      ['Observed hardware', 'Type unknown · 12 vCPU · 30 GB RAM · GB disk unknown'],
      ['Configured offering', 'custom · 16 vCPU · GB RAM unknown · GB disk unknown'],
    ]);
  });
  it('labels a custom boot disk as configured, without inventing observed storage', () => {
    const rows = hardwareRows({
      providerInstanceType: 'e2-custom',
      providerInstanceBootDiskSizeGb: 40,
      providerInstanceArchitecture: 'x86_64',
    });
    expect(rows[0]?.[1]).toContain('40 GB boot disk');
    expect(rows[0]?.[1]).toContain('x86_64');
    expect(rows).toContainEqual(['Observed hardware', 'Unknown — no hardware report']);
  });
  it('does not imply configured capacity is measured while a host awaits a report', () => {
    expect(
      hardwareRows({ providerInstanceType: 'cx53', providerInstanceVcpuCount: 16 })
    ).toContainEqual(['Observed hardware', 'Unknown — no hardware report']);
  });
  it('labels legacy records without substituting a current catalog SKU or CPU count', () => {
    expect(hardwareRows({ vmSize: 'small' })).toEqual([
      ['Observed hardware', 'Unknown — no hardware report'],
      ['Compatibility estimate', 'small'],
    ]);
  });
  it('describes a machine of your own by its size alone', () => {
    expect(
      hardwareRows({
        nodeClass: 'user-owned',
        vmSize: 'medium',
        observedProviderInstanceVcpuCount: 4,
        observedProviderInstanceMemoryMb: 16_384,
        observedProviderInstanceDiskGb: 98,
      })
    ).toEqual([['Hardware', '4 vCPU · 16 GB RAM · 98 GB disk']]);
  });
  it('does not make up an offering for an unknown historical record', () => {
    expect(hardwareRows({})).toEqual([['Observed hardware', 'Unknown — no hardware report']]);
  });
  it('converts canonical request units and preserves an explicitly zero disk request', () => {
    expect(
      requestedResources({
        resolvedReservationJson: JSON.stringify({ cpuMillis: 2500, memoryMb: 5120, diskMb: 0 }),
      })
    ).toBe('2.5 vCPU · 5 GB RAM · 0 GB disk');
  });
  it('shows the resolved OS and only recognized OS labels', () => {
    expect(
      requestedResources({
        resourceRequirementsJson: '{"requiredOs":"linux"}',
        resolvedReservationJson: '{"requiredOs":"macos"}',
      })
    ).toBe('macOS');
    expect(requestedResources({ resourceRequirementsJson: '{"requiredOs":"any"}' })).toBe('Any OS');
    expect(
      requestedResources({ resourceRequirementsJson: '{"requiredOs":"private"}' })
    ).not.toContain('private');
  });
  it.each([
    [250, '0.25'],
    [1, '0.001'],
    [2505, '2.505'],
  ])('preserves milliCPU precision for a %i milliCPU request', (cpuMillis, label) => {
    expect(
      requestedResources({
        resolvedReservationJson: JSON.stringify({ cpuMillis, memoryMb: 1024 }),
      })
    ).toBe(`${label} vCPU · 1 GB RAM`);
    expect(
      requestedResources({
        resourceRequirementsJson: JSON.stringify({ minVcpu: cpuMillis / 1000 }),
      })
    ).toBe(`${label} vCPU`);
  });
  it('marks only translated fields as compatibility estimates', () => {
    expect(
      requestedResources({
        resolvedReservationJson: JSON.stringify({
          cpuMillis: 2000,
          memoryMb: 5120,
          diskMb: 0,
          fieldProvenance: { minVcpu: { compatibility: { legacyVmSize: 'small' } } },
        }),
      })
    ).toBe('2 vCPU (compatibility estimate) · 5 GB RAM · 0 GB disk');
  });
  it('preserves an explicit sharing request and never renders the retired co-tenant cap', () => {
    // Legacy rows still carry maxCoTenants; the scheduler ignores it, so the panel must too.
    expect(
      requestedResources({
        resourceRequirementsJson: JSON.stringify({ exclusiveNode: false, maxCoTenants: 2 }),
      })
    ).toBe('node sharing allowed');
    expect(
      requestedResources({
        resolvedReservationJson: JSON.stringify({
          cpuMillis: 400,
          memoryMb: 820,
          diskMb: 2048,
          exclusiveNode: false,
          maxCoTenants: 2,
        }),
      })
    ).toBe('0.4 vCPU · 0.8 GB RAM · 2 GB disk · node sharing allowed');
  });
  it('never renders arbitrary persisted source identities or diagnostics', () => {
    expect(
      requestedResources({
        resourceRequirementsJson: JSON.stringify({
          minVcpu: 3,
          credentialId: 'private',
          sourceId: 'private',
          reason: 'private',
        }),
      })
    ).toBe('3 vCPU');
  });
  it.each(['{', 'null', '[]', '{"minVcpu":"2"}'])(
    'handles invalid historical request %s',
    (raw) => {
      expect(requestedResources({ resourceRequirementsJson: raw })).toBe(
        'Unknown — no saved resource request'
      );
    }
  );
  it('does not mistake a legacy placement explanation for canonical runtime diagnostics', () => {
    expect(
      parsePlacementDecision(
        JSON.stringify({ reason: 'legacy size chosen', selectedVmSize: 'small' })
      )
    ).toBeNull();
  });
  it('retains applied and evaluated strategies without requiring rollout on old payloads', () => {
    const base = {
      version: 1,
      selectedNodeId: null,
      authority: {
        strategy: 'balanced',
        strategyOrdering: null,
        revalidatedAgainstCurrentAuthority: false,
      },
      hosts: [],
      queue: { state: null, reason: null, nextRetryAt: null },
    };
    expect(parsePlacementDecision(JSON.stringify({ diagnostics: base }))).not.toBeNull();
    const decision = parsePlacementDecision(
      JSON.stringify({
        diagnostics: {
          ...base,
          rollout: {
            mode: 'shadow',
            configuredStrategy: 'pack',
            appliedStrategy: 'balanced',
            cohortPercent: 0,
          },
        },
      })
    );
    expect(decision?.rollout).toEqual({
      mode: 'shadow',
      configuredStrategy: 'pack',
      appliedStrategy: 'balanced',
    });
  });
  it('decodes a queued canonical decision and strips fields outside the display contract', () => {
    const diagnostics = {
      version: 1,
      selectedNodeId: null,
      authority: {
        strategy: 'pack',
        strategyOrdering: 'Existing compatible capacity first',
        revalidatedAgainstCurrentAuthority: false,
        credentialId: 'private',
      },
      queue: { state: 'waiting', nextRetryAt: null, reason: 'provider_account_capacity' },
      hosts: [],
      placementCredentialReference: 'private',
    };
    const result = parsePlacementDecision(JSON.stringify({ diagnostics }));
    expect(result?.queue.state).toBe('waiting');
    expect(result?.authority.revalidatedAgainstCurrentAuthority).toBe(false);
    expect(JSON.stringify(result)).not.toContain('private');
  });
});
