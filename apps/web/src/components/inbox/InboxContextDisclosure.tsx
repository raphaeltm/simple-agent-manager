import type { InboxItemContext } from '@simple-agent-manager/shared';
import { ChevronDown } from 'lucide-react';
import { lazy, Suspense, useCallback, useRef, useState } from 'react';

import { importWithRetry } from '../../lib/lazy-with-retry';
import { contextSummary } from './inbox-model';

// The chat renderer is a large part of the app that the inbox page otherwise never loads.
const InboxContextMessages = lazy(() => importWithRetry(() => import('./InboxContextMessages')));

/**
 * Messages before the ask and what the agent did since, collapsed to one line. Opened, they are
 * drawn as the chat draws them.
 */
export function InboxContextDisclosure({
  context,
  projectId,
  sessionId,
}: {
  context: InboxItemContext;
  projectId: string;
  sessionId: string;
}) {
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const hide = useCallback(() => {
    setOpen(false);
    // The button that hid it is gone; focus goes back to the one that opens it.
    toggleRef.current?.focus();
  }, []);
  const sinceCount = context.since.messages.length + context.since.activityCount;
  return (
    <div
      // Open on a phone, the messages take the width under the agent's avatar too (its 28px and
      // the 10px gap beside it, `AgentTurn`): chat messages need the room.
      className={`min-w-0 rounded-xl border border-[var(--sam-hairline)] ${
        open ? 'max-sm:-ml-[38px]' : ''
      }`}
    >
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-xl border-0 bg-transparent px-3 py-2 text-left text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
      >
        <span className="font-medium text-fg-primary">Context</span>
        <span className="min-w-0 flex-1 text-fg-muted">
          {contextSummary(context.before.length, sinceCount, context.since.truncated)}
        </span>
        <ChevronDown
          size={16}
          aria-hidden="true"
          className={`shrink-0 text-fg-muted transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {open && (
        <Suspense
          fallback={
            <p
              role="status"
              className="m-0 border-t border-[var(--sam-hairline)] px-3 py-3 text-sm text-fg-muted"
            >
              Loading messages…
            </p>
          }
        >
          <InboxContextMessages
            context={context}
            projectId={projectId}
            sessionId={sessionId}
            onHide={hide}
          />
        </Suspense>
      )}
    </div>
  );
}
