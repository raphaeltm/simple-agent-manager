import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

// The charts draw on a canvas, which jsdom does not have. The text beside them stays.
vi.mock('../../../../src/components/chat/resource-timeline/TimelinePanels', () => ({
  TimelinePanels: ({ readout }: { readout: { disk: string; network: string } }) => (
    <>
      <p>disk {readout.disk}</p>
      <p>network {readout.network}</p>
    </>
  ),
}));
vi.mock('../../../../src/components/chat/resource-timeline/TimelineNavigator', () => ({
  TimelineNavigator: () => null,
}));

import {
  chunkDetailFromApi,
  indexFromApi,
} from '../../../../src/components/chat/resource-timeline/resource-source';
import { ResourceTimeline } from '../../../../src/components/chat/resource-timeline/ResourceTimeline';
import type { ResourceTimelineIndexResponse } from '../../../../src/lib/api';

const T0 = Date.UTC(2026, 11, 27, 12);

const MB = 1024 ** 2;

/** One minute for each run: what it wrote, or `null` on a machine that cannot tell. */
function show(name: string, ...written: Array<number | null>) {
  const client = new QueryClient();
  const response = {
    sessionId: 's',
    runs: written.map((_, i) => ({
      workspaceId: `ws-${i}`,
      nodeId: 'n',
      startedAt: T0 + i * 60_000,
      endedAt: T0 + (i + 1) * 60_000,
    })),
    chunks: written.map((ioWriteBytes, i) => ({
      id: `c-${i}`,
      workspaceId: `ws-${i}`,
      startedAt: T0 + i * 60_000,
      endedAt: T0 + (i + 1) * 60_000,
      sampleCount: 12,
      toolSpanCount: 0,
      completeness: ioWriteBytes === null ? { diskUnmeasured: true } : {},
      summary: {
        cpuMeanMillis: 100,
        cpuPeakMillis: 200,
        memoryKernelPeakBytes: 3 * MB,
        networkReceivedBytes: 0,
        networkSentBytes: 61_440,
        networkSampleCount: 12,
        ioReadBytes: 0,
        ioWriteBytes: ioWriteBytes ?? 0,
      },
    })),
    totalChunkCount: written.length,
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
    <QueryClientProvider client={client}>
      <ResourceTimeline source={source} />
    </QueryClientProvider>
  );
  return client;
}

it('keeps complete network totals when detail only carries three of twelve samples', async () => {
  const client = show('thinned', 5 * MB);
  const total = 'network ↑ 60 KB · ↓ 0 B';
  expect(await screen.findByText(total)).toBeInTheDocument();
  const detail = chunkDetailFromApi('c-0', {
    chunkId: 'c-0',
    samples: [5_000, 30_000, 60_000].map((offset) => ({
      t: T0 + offset,
      intervalMillis: 5_000,
      networkSentBytes: 5_120,
      networkReceivedBytes: 0,
    })),
    toolSpans: [],
    gaps: [],
    originalSampleCount: 12,
    downsampled: true,
    downsampleLimit: 3,
  });
  client.setQueryData(['thinned', 'chunk', 'c-0'], detail);
  // The disk readout changes when detail replaces the overview.
  expect(await screen.findByText('disk 0 B written · 0 B read')).toBeInTheDocument();
  expect(screen.getByText(total)).toBeInTheDocument();
});

it('shows what a machine wrote', async () => {
  show('linux', 5 * MB);
  expect(await screen.findByText('disk 5.0 MB written · 0 B read')).toBeInTheDocument();
  // The number is the kernel's on Linux and SAM's own on a Mac.
  expect(screen.getByText(/ · memory peak 3\.0 MB$/)).toBeInTheDocument();
});

it('shows a real 0 for a machine that measured an idle disk', async () => {
  show('idle', 0);
  expect(await screen.findByText('disk 0 B written · 0 B read')).toBeInTheDocument();
});

it('does not claim 0 for a Mac, which cannot tell', async () => {
  show('mac', null);
  expect(await screen.findByText('disk —')).toBeInTheDocument();
});

it('keeps the numbers of an earlier Linux run when the chat went on to a Mac', async () => {
  show('moved', 5 * MB, null);
  expect(await screen.findByText('disk 5.0 MB written · 0 B read')).toBeInTheDocument();
});
