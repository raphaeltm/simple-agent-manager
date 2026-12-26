import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithQuery } from '../test-utils/query-test-utils';

const mocks = vi.hoisted(() => ({
  listTaskEvents: vi.fn(),
  useAuth: vi.fn(),
}));

vi.mock('../../src/components/AuthProvider', () => ({
  useAuth: mocks.useAuth,
}));

vi.mock('../../src/lib/api/tasks', () => ({
  listTaskEvents: mocks.listTaskEvents,
}));

vi.mock('../../src/hooks/useQueryScope', () => ({
  useQueryScope: () => 'user-1',
}));

import { FailureCard } from '../../src/components/debug/FailureCard';

function makeTaskEmbed(overrides: Record<string, unknown> = {}) {
  return {
    id: 'task-001',
    status: 'failed',
    executionStep: 'running',
    errorMessage: 'Agent process exited unexpectedly with code 137',
    taskMode: 'task',
    ...overrides,
  };
}

const defaultEvents = [
  {
    id: 'ev-1',
    taskId: 'task-001',
    fromStatus: null,
    toStatus: 'ready',
    actorType: 'system',
    actorId: null,
    reason: null,
    createdAt: new Date(Date.now() - 600_000).toISOString(),
  },
  {
    id: 'ev-2',
    taskId: 'task-001',
    fromStatus: 'ready',
    toStatus: 'in_progress',
    actorType: 'agent',
    actorId: 'agent-1',
    reason: null,
    createdAt: new Date(Date.now() - 300_000).toISOString(),
  },
  {
    id: 'ev-3',
    taskId: 'task-001',
    fromStatus: 'in_progress',
    toStatus: 'failed',
    actorType: 'system',
    actorId: null,
    reason: 'Agent process exited unexpectedly with code 137',
    createdAt: new Date(Date.now() - 10_000).toISOString(),
  },
];

describe('FailureCard', () => {
  it('shows the Instant bootstrap reason in the collapsed task failure summary', () => {
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed({
          errorMessage:
            'Instant container bootstrap failed: baked_artifact_missing (vm-agent is not executable or version metadata is unreadable). Retry after the update completes.',
          executionStep: null,
        })}
      />
    );
    expect(screen.getByText('Instant startup failed')).toBeInTheDocument();
    expect(screen.getByText(/startup files \(baked_artifact_missing\)/)).toBeInTheDocument();
    expect(screen.queryByText(/could not automatically classify/)).not.toBeInTheDocument();
  });
  it('shows safe generic prompt guidance without a credential settings action', async () => {
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed({ errorMessage: 'agent_prompt_failed' })}
        isSessionCreator
      />
    );
    expect(screen.getByText('Agent request failed')).toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: /connections|MCP settings/i })
    ).not.toBeInTheDocument();
  });
  beforeEach(() => {
    mocks.useAuth.mockReturnValue({ isSuperadmin: false });
    mocks.listTaskEvents.mockResolvedValue({ events: defaultEvents });
  });

  it.each([
    ['model_provider_credential_missing', 'Open agent accounts', '/settings/agents'],
    ['model_provider_credential_rejected', 'Open agent accounts', '/settings/agents'],
    ['mcp_endpoint_needs_auth', 'Review personal MCP settings', '/settings/mcp-servers'],
  ] as const)('links a creator to existing settings for %s', (errorMessage, label, href) => {
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed({ errorMessage })}
        recoverable={false}
        isSessionCreator
      />
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: new RegExp(
          label === 'Review personal MCP settings'
            ? 'Tool connection needs sign-in'
            : 'Agent connection',
          'i'
        ),
      })
    );
    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', href);
    if (label === 'Review personal MCP settings') {
      expect(screen.getByRole('link', { name: 'View project MCP settings' })).toHaveAttribute(
        'href',
        '/projects/proj-1/settings/runtime'
      );
    }
  });

  it('does not offer credential management to another session member', () => {
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed({ errorMessage: 'mcp_endpoint_needs_auth' })}
        recoverable={false}
        isSessionCreator={false}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /tool connection needs sign-in/i }));
    expect(screen.queryByRole('link', { name: /MCP settings/ })).not.toBeInTheDocument();
  });

  it('does not suggest changing credentials for unsupported model access', () => {
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed({ errorMessage: 'model_unavailable' })}
        recoverable={false}
        isSessionCreator
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /model unavailable for this account/i }));
    expect(
      screen.getByText(/changing a working login alone may not grant access/i)
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: /connections|MCP settings/i })
    ).not.toBeInTheDocument();
  });

  it('renders classification label and explanation for agent crash', () => {
    renderWithQuery(
      <FailureCard projectId="proj-1" taskEmbed={makeTaskEmbed()} recoverable={false} />
    );

    expect(screen.getByText('Agent crashed')).toBeInTheDocument();
    expect(screen.getByText(/exited unexpectedly/i)).toBeInTheDocument();
  });

  it('renders classification for capacity errors', () => {
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed({
          errorMessage: 'Server limit reached. You cannot create more servers.',
        })}
        recoverable={false}
      />
    );

    expect(screen.getByText('Cloud capacity')).toBeInTheDocument();
  });

  it('says why a machine of your own did not take the chat, once and in plain words', async () => {
    const errorMessage =
      'The machine in your compute pool did not answer. Check that it is on and connected, then try again.';
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed({ errorMessage, executionStep: 'node_selection' })}
        recoverable={false}
        isSessionCreator
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /Your machine is not available/i }));

    expect(await screen.findByRole('link', { name: 'Open your machines' })).toHaveAttribute(
      'href',
      '/nodes'
    );
    expect(screen.getAllByText(errorMessage)).toHaveLength(1);
    expect(screen.queryByText('node selection')).not.toBeInTheDocument();
    expect(screen.queryByText('Next step')).not.toBeInTheDocument();
  });

  it('renders classification for cancelled tasks', () => {
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed({
          errorMessage: 'Task cancelled by the user.',
          status: 'cancelled',
        })}
        recoverable={false}
      />
    );

    expect(screen.getByText('Cancelled')).toBeInTheDocument();
  });

  it('renders expected human-input expiry as a neutral lifecycle outcome', async () => {
    mocks.useAuth.mockReturnValue({ isSuperadmin: true });
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed({
          errorMessage: 'Human input request expired after timeout',
          status: 'failed',
        })}
        recoverable={false}
      />
    );

    expect(screen.getByText('Input request expired')).toBeInTheDocument();
    expect(screen.queryByText('Retryable')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Input request expired/i }));
    await waitFor(() => {
      expect(screen.getByText(/No debugging is needed/i)).toBeInTheDocument();
    });
    expect(screen.getByText('Reason')).toBeInTheDocument();
    expect(screen.queryByText('Error')).not.toBeInTheDocument();
    expect(screen.queryByText('Copy debug report')).not.toBeInTheDocument();
    expect(screen.queryByText('View in admin errors')).not.toBeInTheDocument();
  });

  it('shows Recoverable badge when recoverable', () => {
    renderWithQuery(
      <FailureCard projectId="proj-1" taskEmbed={makeTaskEmbed()} recoverable={true} />
    );

    expect(screen.getByText('Recoverable')).toBeInTheDocument();
  });

  // Idea 01M89JXTFHW4W3PQ65GTED6D0K: SAM's own usage limit is not a provider overload, and
  // retrying in the same conversation cannot help until the limit changes.
  it('shows the AI usage limit without a Recoverable badge or retry advice', async () => {
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed({
          status: 'in_progress',
          taskMode: 'conversation',
          errorMessage: 'sam_ai_usage_limit_reached',
          executionStep: 'sam_ai_usage_limit_reached',
        })}
        recoverable={true}
      />
    );

    expect(screen.getByText('AI usage limit reached')).toBeInTheDocument();
    expect(screen.queryByText('Provider overloaded')).not.toBeInTheDocument();
    expect(screen.queryByText('Recoverable')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(await screen.findByText(/Settings > Usage/)).toBeInTheDocument();
    expect(screen.queryByText(/Send another message to retry/)).not.toBeInTheDocument();
    expect(screen.getByText(/This session is still open. Fix the cause above/)).toBeInTheDocument();
  });

  it('control: a real provider overload still reads as recoverable', async () => {
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed({
          status: 'in_progress',
          taskMode: 'conversation',
          errorMessage: 'provider_overloaded',
          executionStep: 'provider_overloaded',
        })}
        recoverable={true}
      />
    );

    expect(screen.getByText('Provider overloaded')).toBeInTheDocument();
    expect(screen.getByText('Recoverable')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(await screen.findByText(/Send another message to retry/)).toBeInTheDocument();
  });

  it('expands detail on click', async () => {
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed()}
        sessionId="sess-1"
        workspaceId="ws-1"
        nodeId="node-1"
        recoverable={false}
      />
    );

    const toggleBtn = screen.getByRole('button', { name: /Agent crashed/i });
    fireEvent.click(toggleBtn);

    await waitFor(() => {
      expect(screen.getByText('Next step')).toBeInTheDocument();
    });
    expect(screen.getByText('Timeline')).toBeInTheDocument();
    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(screen.getByTitle(/Task: task-001/)).toBeInTheDocument();
    expect(screen.getByTitle(/Session: sess-1/)).toBeInTheDocument();
    expect(screen.getByTitle(/Workspace: ws-1/)).toBeInTheDocument();
    expect(screen.getByTitle(/Node: node-1/)).toBeInTheDocument();
  });

  it('renders lifecycle timeline events from listTaskEvents', async () => {
    renderWithQuery(
      <FailureCard projectId="proj-1" taskEmbed={makeTaskEmbed()} recoverable={false} />
    );

    fireEvent.click(screen.getByRole('button', { name: /Agent crashed/i }));

    await waitFor(() => {
      expect(mocks.listTaskEvents).toHaveBeenCalledWith('proj-1', 'task-001', 50);
    });

    await waitFor(() => {
      expect(screen.getByText('ready')).toBeInTheDocument();
    });
    expect(screen.getByText('in progress')).toBeInTheDocument();
    expect(screen.getByText('failed')).toBeInTheDocument();
    expect(screen.getByText('by agent')).toBeInTheDocument();
  });

  it('copy debug report button copies to clipboard', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      writable: true,
      configurable: true,
    });

    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed()}
        sessionId="sess-1"
        recoverable={false}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Agent crashed/i }));

    // Wait for the lifecycle events to load so the report can include them.
    await waitFor(() => {
      expect(screen.getByText('failed')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Copy debug report'));

    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledTimes(1);
    });

    const report = writeTextMock.mock.calls[0]![0] as string;
    expect(report).toContain('task-001');
    expect(report).toContain('sess-1');
    expect(report).toContain('agent-crash');
    expect(report).toContain('Agent process exited');
    // The loaded lifecycle timeline is part of the copied report.
    expect(report).toContain('Status Events');
    expect(report).toContain('in_progress → failed');
    expect(report).toContain('Agent process exited unexpectedly with code 137');

    await waitFor(() => {
      expect(screen.getByText('Copied')).toBeInTheDocument();
    });
  });

  it('does not show admin errors link for non-superadmin', () => {
    mocks.useAuth.mockReturnValue({ isSuperadmin: false });

    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed()}
        sessionId="sess-1"
        recoverable={false}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Agent crashed/i }));
    expect(screen.queryByText('View in admin errors')).not.toBeInTheDocument();
  });

  it('shows admin errors link for superadmin', async () => {
    mocks.useAuth.mockReturnValue({ isSuperadmin: true });

    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed()}
        sessionId="sess-1"
        recoverable={false}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Agent crashed/i }));

    await waitFor(() => {
      const link = screen.getByText('View in admin errors');
      expect(link).toBeInTheDocument();
      expect(link.closest('a')).toHaveAttribute('href', expect.stringContaining('/admin/errors'));
      expect(link.closest('a')).toHaveAttribute(
        'href',
        expect.stringContaining('sessionId=sess-1')
      );
      expect(link.closest('a')).toHaveAttribute('href', expect.stringContaining('taskId=task-001'));
    });
  });

  it('shows recoverable guidance when expanded', async () => {
    renderWithQuery(
      <FailureCard projectId="proj-1" taskEmbed={makeTaskEmbed()} recoverable={true} />
    );

    fireEvent.click(screen.getByRole('button', { name: /Agent crashed/i }));

    await waitFor(() => {
      expect(screen.getByText(/Send another message to retry/)).toBeInTheDocument();
    });
  });

  it('shows execution step when available', async () => {
    renderWithQuery(
      <FailureCard
        projectId="proj-1"
        taskEmbed={makeTaskEmbed({ executionStep: 'provisioning_node' })}
        recoverable={false}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Agent crashed/i }));

    await waitFor(() => {
      expect(screen.getByText('provisioning node')).toBeInTheDocument();
    });
  });

  it('handles empty events gracefully', async () => {
    mocks.listTaskEvents.mockResolvedValue({ events: [] });

    renderWithQuery(
      <FailureCard projectId="proj-1" taskEmbed={makeTaskEmbed()} recoverable={false} />
    );

    fireEvent.click(screen.getByRole('button', { name: /Agent crashed/i }));

    await waitFor(() => {
      expect(screen.getByText('No lifecycle events recorded.')).toBeInTheDocument();
    });
  });

  it('handles event loading error gracefully', async () => {
    mocks.listTaskEvents.mockRejectedValue(new Error('Network error'));

    renderWithQuery(
      <FailureCard projectId="proj-1" taskEmbed={makeTaskEmbed()} recoverable={false} />
    );

    fireEvent.click(screen.getByRole('button', { name: /Agent crashed/i }));

    await waitFor(() => {
      expect(screen.getByText('Network error')).toBeInTheDocument();
    });
  });

  it('shows "Copy failed" when the clipboard write rejects', async () => {
    const writeTextMock = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      writable: true,
      configurable: true,
    });

    renderWithQuery(
      <FailureCard projectId="proj-1" taskEmbed={makeTaskEmbed()} recoverable={false} />
    );

    fireEvent.click(screen.getByRole('button', { name: /Agent crashed/i }));
    await waitFor(() => {
      expect(screen.getByText('Copy debug report')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Copy debug report'));

    await waitFor(() => {
      expect(screen.getByText('Copy failed')).toBeInTheDocument();
    });
  });

  it('shows "Copy failed" when the clipboard API is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: undefined,
      writable: true,
      configurable: true,
    });

    renderWithQuery(
      <FailureCard projectId="proj-1" taskEmbed={makeTaskEmbed()} recoverable={false} />
    );

    fireEvent.click(screen.getByRole('button', { name: /Agent crashed/i }));
    await waitFor(() => {
      expect(screen.getByText('Copy debug report')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Copy debug report'));

    await waitFor(() => {
      expect(screen.getByText('Copy failed')).toBeInTheDocument();
    });
  });
});
