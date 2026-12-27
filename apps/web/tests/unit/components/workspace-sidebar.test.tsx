import type { WorkspaceResponse } from '@simple-agent-manager/shared';
import type { Event } from '@simple-agent-manager/shared';
import { fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionTokenUsage, SidebarTab } from '../../../src/components/WorkspaceSidebar';
import { WorkspaceSidebar } from '../../../src/components/WorkspaceSidebar';
import type { GitStatusData } from '../../../src/lib/api';
import { renderWithQuery } from '../../test-utils/query-test-utils';

vi.mock('../../../src/components/AuthProvider', () => ({
  useAuth: () => ({ user: { id: 'user-1' } }),
}));

// ─── Helpers ─────────────────────────────────────────────────

function makeWorkspace(overrides?: Partial<WorkspaceResponse>): WorkspaceResponse {
  return {
    id: 'ws-1',
    name: 'test-workspace',
    repository: 'owner/repo',
    branch: 'main',
    status: 'running',
    vmSize: 'small',
    vmLocation: 'nbg1',
    vmIp: '1.2.3.4',
    lastActivityAt: new Date().toISOString(),
    errorMessage: null,
    createdAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeTabs(): SidebarTab[] {
  return [
    { id: 'chat:c0', kind: 'chat', sessionId: 't1', title: 'Chat 0', status: 'running' },
    { id: 'chat:c1', kind: 'chat', sessionId: 'c1', title: 'Claude Code 1', status: 'running' },
  ];
}

function makeGitStatus(): GitStatusData {
  return {
    staged: [{ path: 'src/a.ts', status: 'M' }],
    unstaged: [
      { path: 'src/b.ts', status: 'M' },
      { path: 'src/c.ts', status: 'M' },
    ],
    untracked: [{ path: 'new.txt', status: '??' }],
  };
}

function makeTokenUsages(): SessionTokenUsage[] {
  return [
    {
      sessionId: 'c1',
      label: 'Claude Code 1',
      usage: { inputTokens: 12400, outputTokens: 3200, totalTokens: 15600 },
    },
  ];
}

function makeEvents(): Event[] {
  return [
    {
      id: 'e1',
      level: 'info',
      type: 'workspace.ready',
      message: 'Workspace is ready',
      createdAt: new Date().toISOString(),
    },
  ];
}

const defaultProps = {
  workspace: makeWorkspace(),
  isRunning: true,
  isMobile: false,
  actionLoading: false,
  onStop: vi.fn(),
  onRestart: vi.fn(),
  onRebuild: vi.fn(),
  displayNameInput: 'test-workspace',
  onDisplayNameChange: vi.fn(),
  onRename: vi.fn(),
  renaming: false,
  workspaceTabs: makeTabs(),
  activeTabId: 'chat:c0',
  onSelectTab: vi.fn(),
  gitStatus: makeGitStatus(),
  onOpenGitChanges: vi.fn(),
  sessionTokenUsages: makeTokenUsages(),
  detectedPorts: [],
  workspaceEvents: makeEvents(),
};

describe('WorkspaceSidebar', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  // ── Header / Lifecycle ──

  it('renders rename input and lifecycle buttons when running', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} />);
    expect(screen.getByDisplayValue('test-workspace')).toBeInTheDocument();
    expect(screen.getByText('Rename')).toBeInTheDocument();
    expect(screen.getByText('Rebuild')).toBeInTheDocument();
    expect(screen.getByText('Stop')).toBeInTheDocument();
  });

  it('shows Restart button when stopped', () => {
    renderWithQuery(
      <WorkspaceSidebar
        {...defaultProps}
        isRunning={false}
        workspace={makeWorkspace({ status: 'stopped' })}
      />
    );
    expect(screen.getByText('Restart')).toBeInTheDocument();
    expect(screen.queryByText('Stop')).not.toBeInTheDocument();
  });

  it('calls onStop when Stop is clicked', () => {
    const onStop = vi.fn();
    renderWithQuery(<WorkspaceSidebar {...defaultProps} onStop={onStop} />);
    fireEvent.click(screen.getByText('Stop'));
    expect(onStop).toHaveBeenCalledOnce();
  });

  it('calls onRename when Rename is clicked', () => {
    const onRename = vi.fn();
    renderWithQuery(<WorkspaceSidebar {...defaultProps} onRename={onRename} />);
    fireEvent.click(screen.getByText('Rename'));
    expect(onRename).toHaveBeenCalledOnce();
  });

  it('calls onRename on Enter key in name input', () => {
    const onRename = vi.fn();
    renderWithQuery(<WorkspaceSidebar {...defaultProps} onRename={onRename} />);
    fireEvent.keyDown(screen.getByDisplayValue('test-workspace'), { key: 'Enter' });
    expect(onRename).toHaveBeenCalledOnce();
  });

  // ── Workspace Info ──

  it('renders workspace info section with repo, branch, VM details', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} />);
    expect(screen.getByText('owner/repo')).toBeInTheDocument();
    expect(screen.getByText('main')).toBeInTheDocument();
    expect(screen.getByText('Compatibility estimate')).toBeInTheDocument();
    expect(screen.getByText('small')).toBeInTheDocument();
    expect(screen.getByText('Unknown — no hardware report')).toBeInTheDocument();
    expect(screen.getByText(/Nuremberg, DE/)).toBeInTheDocument();
  });

  it('renders repository as external link', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} />);
    const link = screen.getByText('owner/repo').closest('a');
    expect(link).toHaveAttribute('href', 'https://github.com/owner/repo');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('shows shutdown countdown', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} />);
    // Deadline is 30 min in the future, so should show ~29-30m somewhere
    const allTimeTexts = screen.getAllByText(/\d+m/);
    expect(allTimeTexts.length).toBeGreaterThanOrEqual(1);
  });

  // ── Sessions ──

  it('renders session tabs with status dots', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} />);
    expect(screen.getByText('Chat 0')).toBeInTheDocument();
    // "Claude Code 1" appears in both Sessions and Token Usage — use getAllByText
    expect(screen.getAllByText('Claude Code 1').length).toBeGreaterThanOrEqual(1);
  });

  it('shows active indicator on selected tab', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} activeTabId="chat:c0" />);
    expect(screen.getByText('active')).toBeInTheDocument();
  });

  it('calls onSelectTab when a session row is clicked', () => {
    const onSelectTab = vi.fn();
    // Use only chat tabs to avoid "Claude Code 1" duplicate
    const tabs: SidebarTab[] = [
      { id: 'chat:c0', kind: 'chat', sessionId: 't1', title: 'Chat 0', status: 'running' },
      { id: 'chat:c2', kind: 'chat', sessionId: 't2', title: 'Chat 2', status: 'running' },
    ];
    renderWithQuery(
      <WorkspaceSidebar
        {...defaultProps}
        workspaceTabs={tabs}
        sessionTokenUsages={[]}
        onSelectTab={onSelectTab}
      />
    );
    fireEvent.click(screen.getByText('Chat 2'));
    expect(onSelectTab).toHaveBeenCalledOnce();
    expect(onSelectTab).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'chat:c2', kind: 'chat' })
    );
  });

  it('shows session count badge', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} />);
    // 2 tabs — badge appears as "2". Use getAllByText since "2" may appear elsewhere
    expect(screen.getAllByText('2').length).toBeGreaterThanOrEqual(1);
  });

  // ── Git Summary ──

  it('renders git summary with View Changes button', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} />);
    expect(screen.getByText('View Changes')).toBeInTheDocument();
    // "staged" appears in "1 staged", "unstaged" in "2 unstaged", "untracked" in "1 untracked"
    // The word "staged" appears in both "staged" and "unstaged", so use getAllByText
    expect(screen.getAllByText(/staged/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/unstaged/)).toBeInTheDocument();
    expect(screen.getByText(/untracked/)).toBeInTheDocument();
  });

  it('shows View Changes button that calls onOpenGitChanges', () => {
    const onOpenGitChanges = vi.fn();
    renderWithQuery(<WorkspaceSidebar {...defaultProps} onOpenGitChanges={onOpenGitChanges} />);
    fireEvent.click(screen.getByText('View Changes'));
    expect(onOpenGitChanges).toHaveBeenCalledOnce();
  });

  it('shows git badge with total count', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} />);
    // 1 staged + 2 unstaged + 1 untracked = 4
    expect(screen.getAllByText('4').length).toBeGreaterThanOrEqual(1);
  });

  // ── Token Usage ──

  it('renders token usage for sessions', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} />);
    expect(screen.getByText(/12\.4K in/)).toBeInTheDocument();
    expect(screen.getByText(/3\.2K out/)).toBeInTheDocument();
  });

  it('hides token usage section when no usage data', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} sessionTokenUsages={[]} />);
    expect(screen.queryByText('Token Usage')).not.toBeInTheDocument();
  });

  it('shows total row when multiple sessions have usage', () => {
    const usages: SessionTokenUsage[] = [
      {
        sessionId: 'c1',
        label: 'Claude Code 1',
        usage: { inputTokens: 10000, outputTokens: 2000, totalTokens: 12000 },
      },
      {
        sessionId: 'c2',
        label: 'Claude Code 2',
        usage: { inputTokens: 5000, outputTokens: 1000, totalTokens: 6000 },
      },
    ];
    renderWithQuery(<WorkspaceSidebar {...defaultProps} sessionTokenUsages={usages} />);
    expect(screen.getByText('Total')).toBeInTheDocument();
    expect(screen.getByText(/15\.0K in/)).toBeInTheDocument();
  });

  // ── Events ──

  it('renders events section collapsed by default', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} />);
    // Events section exists but content is hidden by default
    expect(screen.getByText(/Events/)).toBeInTheDocument();
    // The event message should NOT be visible (collapsed by default)
    expect(screen.queryByText('Workspace is ready')).not.toBeInTheDocument();
  });

  it('shows events when Events section is expanded', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} />);
    // Click the Events header to expand
    fireEvent.click(screen.getByText(/Events/));
    expect(screen.getByText('Workspace is ready')).toBeInTheDocument();
  });

  // ── Missing data handling ──

  it('handles null workspace gracefully', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} workspace={null} />);
    expect(screen.getByText('Workspace Info')).toBeInTheDocument();
  });

  it('handles null gitStatus gracefully', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} gitStatus={null} />);
    expect(screen.getByText('Loading...')).toBeInTheDocument();
  });

  it('hides git section when not running', () => {
    renderWithQuery(
      <WorkspaceSidebar
        {...defaultProps}
        isRunning={false}
        workspace={makeWorkspace({ status: 'stopped' })}
      />
    );
    expect(screen.queryByText('Git Changes')).not.toBeInTheDocument();
  });

  // ── Active Ports ──

  it('renders Active Ports section when ports are detected', () => {
    const ports = [
      {
        port: 3000,
        address: '0.0.0.0',
        label: 'Dev Server',
        url: 'https://ws-ws1--3000.example.com',
        detectedAt: new Date().toISOString(),
      },
      {
        port: 8080,
        address: '127.0.0.1',
        label: 'HTTP Alt',
        url: 'https://ws-ws1--8080.example.com',
        detectedAt: new Date().toISOString(),
      },
    ];
    renderWithQuery(<WorkspaceSidebar {...defaultProps} detectedPorts={ports} />);
    expect(screen.getByText('Active Ports')).toBeInTheDocument();
    expect(screen.getByText('3000')).toBeInTheDocument();
    expect(screen.getByText('8080')).toBeInTheDocument();
    expect(screen.getByText('Dev Server')).toBeInTheDocument();
    expect(screen.getByText('HTTP Alt')).toBeInTheDocument();
  });

  it('shows (local) indicator for 127.0.0.1 bindings', () => {
    const ports = [
      {
        port: 8080,
        address: '127.0.0.1',
        label: 'HTTP Alt',
        url: 'https://ws-ws1--8080.example.com',
        detectedAt: new Date().toISOString(),
      },
    ];
    renderWithQuery(<WorkspaceSidebar {...defaultProps} detectedPorts={ports} />);
    expect(screen.getByText('(local)')).toBeInTheDocument();
  });

  it('hides Active Ports section when no ports detected', () => {
    renderWithQuery(<WorkspaceSidebar {...defaultProps} detectedPorts={[]} />);
    expect(screen.queryByText('Active Ports')).not.toBeInTheDocument();
  });

  it('hides Active Ports section when not running', () => {
    const ports = [
      {
        port: 3000,
        address: '0.0.0.0',
        label: 'Dev Server',
        url: 'https://ws-ws1--3000.example.com',
        detectedAt: new Date().toISOString(),
      },
    ];
    renderWithQuery(
      <WorkspaceSidebar
        {...defaultProps}
        isRunning={false}
        detectedPorts={ports}
        workspace={makeWorkspace({ status: 'stopped' })}
      />
    );
    expect(screen.queryByText('Active Ports')).not.toBeInTheDocument();
  });

  it('renders port links with correct href', () => {
    const ports = [
      {
        port: 3000,
        address: '0.0.0.0',
        label: 'Dev Server',
        url: 'https://ws-ws1--3000.example.com',
        detectedAt: new Date().toISOString(),
      },
    ];
    renderWithQuery(<WorkspaceSidebar {...defaultProps} detectedPorts={ports} />);
    const link = screen.getByText('3000').closest('a');
    expect(link).toHaveAttribute(
      'href',
      'http://localhost:8787/api/workspaces/ws-1/port-access?port=3000'
    );
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('shows port badge with count', () => {
    const ports = [
      {
        port: 3000,
        address: '0.0.0.0',
        label: 'Dev Server',
        url: 'https://ws-ws1--3000.example.com',
        detectedAt: new Date().toISOString(),
      },
      {
        port: 5173,
        address: '0.0.0.0',
        label: 'Vite',
        url: 'https://ws-ws1--5173.example.com',
        detectedAt: new Date().toISOString(),
      },
    ];
    renderWithQuery(<WorkspaceSidebar {...defaultProps} detectedPorts={ports} />);
    // Badge should show "2" - use getAllByText since other "2" badges may exist
    expect(screen.getAllByText('2').length).toBeGreaterThanOrEqual(1);
  });
});
