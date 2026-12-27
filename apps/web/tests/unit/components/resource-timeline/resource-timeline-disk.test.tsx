import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

// The charts draw on a canvas, which jsdom does not have. The text beside them stays.
vi.mock('../../../../src/components/chat/resource-timeline/TimelinePanels', () => ({
  TimelinePanels: ({ readout }: { readout: { disk: string } }) => <p>disk {readout.disk}</p>,
}));
vi.mock('../../../../src/components/chat/resource-timeline/TimelineNavigator', () => ({
  TimelineNavigator: () => null,
}));

import { indexFromApi } from '../../../../src/components/chat/resource-timeline/resource-source';
import { ResourceTimeline } from '../../../../src/components/chat/resource-timeline/ResourceTimeline';
import type { ResourceTimelineIndexResponse } from '../../../../src/lib/api';

const T0 = Date.UTC(2026, 11, 27, 12);

function show(name: string, ioWriteBytes: number) {
  const response = {
    sessionId: 's',
    runs: [{ workspaceId: 'ws', nodeId: 'n', startedAt: T0, endedAt: T0 + 60_000 }],
    chunks: [
      {
        id: 'c',
        workspaceId: 'ws',
        startedAt: T0,
        endedAt: T0 + 60_000,
        sampleCount: 12,
        toolSpanCount: 0,
        completeness: {},
        summary: { cpuMeanMillis: 100, cpuPeakMillis: 200, ioReadBytes: 0, ioWriteBytes },
      },
    ],
    totalChunkCount: 1,
    omittedChunkCount: 0,
    maxChunks: 1000,
    collection: 'recorded',
    runtime: 'vm',
  } as unknown as ResourceTimelineIndexResponse;
  const source = {
    cacheKey: [name],
    loadIndex: async () => indexFromApi(response),
    loadChunk: () => new Promise<never>(() => undefined),
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ResourceTimeline source={source} />
    </QueryClientProvider>
  );
}

it('shows what a machine wrote', async () => {
  show('linux', 5 * 1024 ** 2);
  expect(await screen.findByText('disk 5.0 MB written · 0 B read')).toBeInTheDocument();
});

it('does not claim 0 for a Mac, which cannot tell', async () => {
  show('mac', 0);
  expect(await screen.findByText('disk —')).toBeInTheDocument();
});
