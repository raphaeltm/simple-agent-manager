import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import { SessionStatusCapsules } from '../../../src/components/project-message-view/SessionStatusBanners';
import type { AgentActivityState } from '../../../src/components/project-message-view/types';
import type { UseSessionLifecycleResult } from '../../../src/components/project-message-view/useSessionLifecycle.types';

const MINUTE = 60_000;

// Every agent start reports `recovering`: a chat's first start, the end of a wake and the
// return after a restart of the VM agent. Only the restart may say "Agent restarting".
function lifecycle(
  agentRestartStartedAt: number | null,
  more: { agentActivity?: AgentActivityState; promptStartedAt?: number | null } = {}
): UseSessionLifecycleResult {
  return {
    session: { isMine: true },
    messages: [],
    sessionState: 'active',
    isResuming: false,
    agentActivity: 'recovering',
    agentRestartStartedAt,
    promptStartedAt: null,
    ...more,
  } as unknown as UseSessionLifecycleResult;
}

function renderBanners(lc: UseSessionLifecycleResult) {
  return render(
    <MemoryRouter>
      <div data-testid="liveness">chat</div>
      <SessionStatusCapsules lc={lc} />
    </MemoryRouter>
  );
}

const RESTARTING = 'Agent restarting. Messages will wait.';

describe('agent restarting banner', () => {
  it('shows for a recovering chat whose VM agent restarted', () => {
    renderBanners(lifecycle(Date.now()));
    expect(screen.getByText(RESTARTING)).toBeTruthy();
  });

  it('does not show for an agent start that is not a restart', () => {
    renderBanners(lifecycle(null));
    expect(screen.getByTestId('liveness')).toBeTruthy();
    expect(screen.queryByText(RESTARTING)).toBeNull();
  });

  // Sending a message sets the local activity to `prompting` before the server answers that it
  // only queued it. The restart is not over until the server says so.
  it('stays while a message sent during the restart waits', () => {
    renderBanners(lifecycle(Date.now(), { agentActivity: 'prompting' }));
    expect(screen.getByText(RESTARTING)).toBeTruthy();
  });

  // A turn that ran for 45 minutes when the restart cut it off keeps its start; the capsule says
  // how long the restart has taken.
  it('counts from the start of the restart, not of the cut-off turn', () => {
    const now = Date.now();
    renderBanners(lifecycle(now - 20_000, { promptStartedAt: now - 45 * MINUTE }));
    const capsule = screen.getByText(RESTARTING).closest('[role="status"]')?.parentElement;
    expect(capsule?.parentElement?.textContent).toMatch(/\((20|21)s\)/);
    expect(capsule?.parentElement?.textContent).not.toContain('45m');
  });

  it('shows 0s for a restart start ahead of this clock', () => {
    renderBanners(lifecycle(Date.now() + 5 * MINUTE));
    const capsule = screen.getByText(RESTARTING).closest('[role="status"]')?.parentElement;
    expect(capsule?.parentElement?.textContent).toContain('(0s)');
  });
});
