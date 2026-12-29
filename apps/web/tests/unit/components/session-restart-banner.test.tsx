import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import { SessionStatusCapsules } from '../../../src/components/project-message-view/SessionStatusBanners';
import type { UseSessionLifecycleResult } from '../../../src/components/project-message-view/useSessionLifecycle.types';

// Every agent start reports `recovering`: a chat's first start, the end of a wake and the
// return after a restart of the VM agent. Only the restart may say "Agent restarting".
function lifecycle(agentRestarting: boolean): UseSessionLifecycleResult {
  return {
    session: { isMine: true },
    messages: [],
    sessionState: 'active',
    isResuming: false,
    agentActivity: 'recovering',
    agentRestarting,
    promptStartedAt: null,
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

describe('agent restarting banner', () => {
  it('shows for a recovering chat whose VM agent restarted', () => {
    renderBanners(lifecycle(true));
    expect(screen.getByText('Agent restarting. Messages will wait.')).toBeTruthy();
  });

  it('does not show for an agent start that is not a restart', () => {
    renderBanners(lifecycle(false));
    expect(screen.getByTestId('liveness')).toBeTruthy();
    expect(screen.queryByText('Agent restarting. Messages will wait.')).toBeNull();
  });
});
