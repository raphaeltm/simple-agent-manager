/** The card of a machine, drawn from the heartbeat the machine really sends (shared fixture). */
import type { NodeResponse, NodeWorkspaceResourceUsage } from '@simple-agent-manager/shared';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import machineHeartbeat from '../../../../../../../tests/fixtures/own-machine-heartbeat-v1.json';
import { NodeUsagePane } from '../../../../../src/components/node/usage/NodeUsagePane';

const NOW = Date.parse('2026-12-27T12:00:10Z');
const MINUTE = 60_000;

function machine(lastMetrics: unknown): NodeResponse {
  return {
    id: 'NODE1',
    name: 'Mac mini',
    status: 'running',
    healthStatus: 'healthy',
    nodeRole: 'workspace',
    nodeClass: 'user-owned',
    providerInstanceVcpuCount: 8,
    providerInstanceMemoryMb: 16384,
    lastHeartbeatAt: '2026-12-27T12:00:05Z',
    heartbeatStaleAfterSeconds: 180,
    lastMetrics,
  } as unknown as NodeResponse;
}

function chat(workspaceId: string, cpuMillis?: number): NodeWorkspaceResourceUsage {
  return {
    workspaceId,
    status: 'running',
    holdsReservation: true,
    reservation: { cpuMillis: 2000, memoryMb: 4096, exclusiveNode: false },
    series:
      cpuMillis === undefined
        ? { start: [], cpuMillis: [], memoryBytes: [] }
        : { start: [NOW - 2 * MINUTE], cpuMillis: [cpuMillis], memoryBytes: [1024 ** 3] },
    session: null,
  } as unknown as NodeWorkspaceResourceUsage;
}

/** The two lines over and under the chart, as a person reads them. */
function totals(node: NodeResponse, sessions: NodeWorkspaceResourceUsage[]): string {
  render(
    <MemoryRouter>
      <NodeUsagePane
        node={node}
        sessions={sessions}
        usageWindow={{ windowStart: NOW - 60 * MINUTE, windowEnd: NOW, bucketMs: MINUTE }}
        clock={NOW}
        onStop={() => {}}
        onDelete={() => {}}
      />
    </MemoryRouter>
  );
  const chart = within(screen.getByTestId('machine-chart'));
  return [chart.getByText(/^memory/), chart.getByText(/^cpu/)]
    .map((line) => line.parentElement?.textContent)
    .join(' | ');
}

describe('the usage card of an own machine', () => {
  it('adds up what the machine reports for each chat', () => {
    expect(
      totals(machine(machineHeartbeat.metrics), [chat('WS1', 1200), chat('WS2', 300)])
    ).toMatch(/^memory 2\.0 GB\s*of 16 GB \| cpu 1\.5\s*of 8\.0 vCPU$/);
  });

  it('shows the memory of new chats before their history arrives', () => {
    expect(totals(machine(machineHeartbeat.metrics), [chat('WS1'), chat('WS2')])).toMatch(
      /^memory 2\.0 GB\s*of 16 GB \| cpu: no reading yet$/
    );
  });

  it('says that there is no reading, not 0, when the machine measured nothing', () => {
    const older = { ...machineHeartbeat.metrics, workspaceMemory: undefined };
    expect(totals(machine(older), [chat('WS1'), chat('WS2')])).toBe(
      'memory: no reading yet | cpu: no reading yet'
    );
  });

  it('says that the total is partial when one chat has no reading', () => {
    const text = totals(machine(machineHeartbeat.metrics), [chat('WS1', 1200), chat('WS3')]);
    expect(text).toMatch(
      /^memory 1\.5 GB\s*of 16 GB\s*· partial: No reading yet for 1 session \| cpu 1\.2\s*of 8\.0 vCPU\s*· partial: No reading yet for 1 session$/
    );
  });
});
