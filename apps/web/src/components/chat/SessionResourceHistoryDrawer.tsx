import { SegmentedControl, Spinner } from '@simple-agent-manager/ui';
import { Activity } from 'lucide-react';
import { lazy, Suspense, useRef, useState } from 'react';

import { importWithRetry } from '../../lib/lazy-with-retry';
import { GlassSheet, GlassSheetHeader } from '../shell/GlassSheet';
import type { ResourceHistorySource } from './resource-timeline/resource-source';
import { useDialogFocusTrap } from './useDialogFocusTrap';

/** Loaded on first open so the chat route never downloads the charting code. */
const ResourceTimeline = lazy(() =>
  importWithRetry(() => import('./resource-timeline/ResourceTimeline')).then((module) => ({
    default: module.ResourceTimeline,
  }))
);

const NetworkAudit = lazy(() => importWithRetry(() => import('./resource-timeline/NetworkAudit')));

interface SessionResourceHistoryDrawerProps {
  source: ResourceHistorySource;
  projectId: string;
  sessionId: string;
  onClose: () => void;
}

export function SessionResourceHistoryDrawer({
  source,
  projectId,
  sessionId,
  onClose,
}: Readonly<SessionResourceHistoryDrawerProps>) {
  const [view, setView] = useState<'session' | 'project'>('session');
  const panelRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(panelRef, onClose);

  return (
    <GlassSheet
      label="Session resources"
      panelRef={panelRef}
      onBackdropClick={onClose}
      backdrop="desktop"
      mobile="full"
      widthClassName="w-full md:w-[min(460px,55vw)]"
      zClassName="z-50"
      backdropZClassName="z-40"
      animated={false}
    >
      <GlassSheetHeader
        icon={<Activity size={20} strokeWidth={1.75} />}
        title="Resources"
        onClose={onClose}
        closeLabel="Close resources"
      >
        <SegmentedControl<'session' | 'project'>
          label="Resource view"
          size="lg"
          className="mt-1 [&_button]:min-h-11"
          options={[
            { value: 'session', label: 'This chat' },
            { value: 'project', label: 'Project network' },
          ]}
          value={view}
          onChange={(next) => {
            if (next !== view) scrollRef.current?.scrollTo(0, 0);
            setView(next);
          }}
        />
      </GlassSheetHeader>
      <div ref={scrollRef} className="relative flex-1 min-h-0 overflow-y-auto p-3">
        <Suspense
          fallback={
            <div className="flex items-center justify-center py-10">
              <Spinner size="sm" />
            </div>
          }
        >
          <div hidden={view !== 'session'}>
            <ResourceTimeline source={source} />
          </div>
          {view === 'project' && (
            <NetworkAudit projectId={projectId} sessionId={sessionId} onClose={onClose} />
          )}
        </Suspense>
      </div>
    </GlassSheet>
  );
}
