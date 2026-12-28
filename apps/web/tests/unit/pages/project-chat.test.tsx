import type { Task, TaskSummary } from '@simple-agent-manager/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listAgents: vi.fn(),
  listAgentProfiles: vi.fn(),
  getInstantRuntimeEnabled: vi.fn().mockResolvedValue(true),
  getProject: vi.fn(),
  listSkills: vi.fn().mockResolvedValue([]),
  createAgentProfile: vi
    .fn()
    .mockImplementation((_projectId: string, data: Record<string, unknown>) =>
      Promise.resolve({
        id: 'created-profile',
        projectId: 'proj-1',
        userId: 'user-1',
        name: typeof data.name === 'string' ? data.name : 'Created Profile',
        description: (data.description as string | null | undefined) ?? null,
        agentType: typeof data.agentType === 'string' ? data.agentType : 'claude-code',
        model: null,
        permissionMode: (data.permissionMode as string | null | undefined) ?? null,
        systemPromptAppend: null,
        maxTurns: null,
        timeoutMinutes: null,
        vmSizeOverride: (data.vmSizeOverride as string | null | undefined) ?? null,
        provider: null,
        vmLocation: null,
        workspaceProfile: (data.workspaceProfile as string | null | undefined) ?? null,
        devcontainerConfigName: null,
        taskMode: (data.taskMode as string | null | undefined) ?? null,
        runtime: (data.runtime as string | null | undefined) ?? null,
        isBuiltin: false,
        createdAt: '2026-05-28T00:00:00.000Z',
        updatedAt: '2026-05-28T00:00:00.000Z',
      })
    ),
  getProfilePickerState: vi
    .fn()
    .mockResolvedValue({ usage: [], hiddenProfileIds: [], usageWindowDays: 30 }),
  updateProfilePicker: vi
    .fn()
    .mockImplementation((_projectId: string, change: { hide?: string[] }) =>
      Promise.resolve({ hiddenProfileIds: change.hide ?? [] })
    ),
  listChatSessions: vi.fn(),
  listCredentials: vi.fn(),
  getTrialStatus: vi.fn(),
  getProviderCatalog: vi.fn(),
  listProjectTasks: vi.fn(),
  submitTask: vi.fn(),
  startInstantChatSession: vi.fn(),
  stopChatSession: vi.fn(),
  sleepChatSession: vi.fn(),
  getProjectTask: vi.fn(),
  getTranscribeApiUrl: vi.fn(() => 'https://api.test.com/api/transcribe'),
  closeConversationTask: vi.fn(),
  resolveAttentionAnswer: vi.fn(),
  // Account reads behind the picker's usage (useAccountsData).
  getMyCredentialLimits: vi.fn(),
  getResolutionStatus: vi.fn(),
  listCCCredentials: vi.fn(),
  listCCConfigurations: vi.fn(),
  listCCAttachments: vi.fn(),
  listProfilePins: vi.fn(),
  availableCommands: [] as Array<{
    name: string;
    description: string;
    source: 'client' | 'static' | 'cached' | 'agent';
  }>,
  /** Captures the onSessionEvent callback passed to useProjectWebSocket. */
  capturedOnSessionEvent: null as
    ((event: { type: string; payload: Record<string, unknown> }) => void) | null,
  /** Captures the onReconnected callback passed to useProjectWebSocket. */
  capturedOnReconnected: null as (() => void) | null,
}));

// `useQueryScope()` reads the authenticated identity, and every migrated query
// is keyed by it. Without a provider `useAuth` throws, so supply a stable identity.
vi.mock('../../../src/components/AuthProvider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'user@example.com', name: 'Test User' } }),
}));

vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api')>()),
  listAgents: mocks.listAgents,
  listAgentProfiles: mocks.listAgentProfiles,
  listSkills: mocks.listSkills,
  createAgentProfile: mocks.createAgentProfile,
  getInstantRuntimeEnabled: mocks.getInstantRuntimeEnabled,
  getProject: mocks.getProject,
  getProfilePickerState: mocks.getProfilePickerState,
  updateProfilePicker: mocks.updateProfilePicker,
  listChatSessions: mocks.listChatSessions,
  listCredentials: mocks.listCredentials,
  getTrialStatus: mocks.getTrialStatus,
  getProviderCatalog: mocks.getProviderCatalog,
  listProjectTasks: mocks.listProjectTasks,
  submitTask: mocks.submitTask,
  startInstantChatSession: mocks.startInstantChatSession,
  stopChatSession: mocks.stopChatSession,
  // Session-scoped sleep, so a grantee can sleep a chat shared with them.
  sleepChatSession: mocks.sleepChatSession,
  getProjectTask: mocks.getProjectTask,
  getTranscribeApiUrl: mocks.getTranscribeApiUrl,
  closeConversationTask: mocks.closeConversationTask,
  resolveAttentionAnswer: mocks.resolveAttentionAnswer,
  getMyCredentialLimits: mocks.getMyCredentialLimits,
  getResolutionStatus: mocks.getResolutionStatus,
  listCCCredentials: mocks.listCCCredentials,
  listCCConfigurations: mocks.listCCConfigurations,
  listCCAttachments: mocks.listCCAttachments,
  listProfilePins: mocks.listProfilePins,
}));

vi.mock('../../../src/components/task-hierarchy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/components/task-hierarchy')>();
  return {
    ...actual,
    HierarchyModal: ({
      isOpen,
      focusTaskId,
      onNavigate,
    }: {
      isOpen: boolean;
      focusTaskId: string;
      onNavigate: (sessionId: string) => void;
    }) =>
      isOpen ? (
        <dialog open aria-label="Task hierarchy" data-focus-task-id={focusTaskId}>
          Task hierarchy for {focusTaskId}
          <button type="button" onClick={() => onNavigate('stale-parent-session')}>
            Open parent session
          </button>
        </dialog>
      ) : null,
  };
});

// Spreads the real module so pure helpers keep their real behavior (the composer
// builds appended dictation via appendDictatedText); only the components that
// actually need stubbing are overridden below.
vi.mock('@simple-agent-manager/acp-client', async (importActual) => ({
  ...(await importActual<typeof import('@simple-agent-manager/acp-client')>()),
  VoiceButton: ({
    onTranscription,
    disabled,
  }: {
    onTranscription: (text: string) => void;
    disabled?: boolean;
  }) => (
    <button
      data-testid="voice-button"
      disabled={disabled}
      onClick={() => onTranscription('hello world')}
    >
      Voice
    </button>
  ),
  MentionPalette: () => null,
  SlashCommandPalette: () => null,
  CLIENT_COMMANDS: [],
  getAllStaticCommands: () => [],
  getStaticCommands: () => [],
}));

vi.mock('../../../src/hooks/useAvailableCommands', () => ({
  useAvailableCommands: () => ({
    commands: mocks.availableCommands,
    isLoading: false,
    persistCommands: vi.fn(),
  }),
}));

vi.mock('../../../src/hooks/useProjectWebSocket', () => ({
  useProjectWebSocket: ({
    onSessionEvent,
    onReconnected,
  }: {
    onSessionEvent?: (event: { type: string; payload: Record<string, unknown> }) => void;
    onReconnected?: () => void;
  }) => {
    mocks.capturedOnSessionEvent = onSessionEvent ?? null;
    mocks.capturedOnReconnected = onReconnected ?? null;
    return { connectionState: 'connected' };
  },
}));

const capturedMessageViewProps = { current: null as Record<string, unknown> | null };
vi.mock('../../../src/components/project-message-view', () => ({
  ProjectMessageView: (props: Record<string, unknown>) => {
    capturedMessageViewProps.current = props;
    const onFork = props.onFork as (() => void) | undefined;
    const onRetry = props.onRetry as (() => void) | undefined;
    return (
      <div>
        <div data-testid="message-view">{String(props.sessionId)}</div>
        {onFork && (
          <button type="button" aria-label="Fork session" onClick={onFork}>
            Fork session
          </button>
        )}
        {onRetry && (
          <button type="button" aria-label="Retry task" onClick={onRetry}>
            Retry task
          </button>
        )}
      </div>
    );
  },
}));

import { prefetchProjectRoute } from '../../../src/lib/project-route-prefetch';
import { projectQueryKeys } from '../../../src/lib/query-options';
import { Project } from '../../../src/pages/Project';
import { ProjectChat } from '../../../src/pages/project-chat';
import { ProvisioningIndicator } from '../../../src/pages/project-chat/ProvisioningIndicator';
import { ProjectContext, type ProjectContextValue } from '../../../src/pages/ProjectContext';
import { QueryTestWrapper } from '../../test-utils/query-test-utils';
import { accountRows, mergeRows } from '../components/accounts/fixtures';

const PROJECT_ID = 'proj-1';

const SESSION_1 = {
  id: 'session-1',
  workspaceId: 'ws-1',
  topic: 'First chat',
  status: 'active',
  messageCount: 3,
  startedAt: Date.now() - 60000,
  endedAt: null,
  createdAt: Date.now() - 60000,
};

const SESSION_2 = {
  id: 'session-2',
  workspaceId: 'ws-2',
  topic: 'Second chat',
  status: 'stopped',
  messageCount: 1,
  startedAt: Date.now() - 120000,
  endedAt: Date.now() - 90000,
  createdAt: Date.now() - 120000,
};

const SESSION_WITH_TASK = {
  ...SESSION_2,
  id: 'session-with-task',
  topic: 'Fix the login bug',
  taskId: 'task-1',
  task: {
    id: 'task-1',
    status: 'failed',
    errorMessage: 'Agent crashed unexpectedly',
    outputBranch: 'sam/fix-login-bug',
  },
};

function renderProjectChat(
  path = `/projects/${PROJECT_ID}/chat`,
  multiplayer = false,
  resourceRequirementsJson?: string
) {
  const contextValue: ProjectContextValue = {
    projectId: PROJECT_ID,
    project:
      multiplayer || resourceRequirementsJson
        ? ({
            id: PROJECT_ID,
            name: 'Project',
            multiplayerActive: multiplayer,
            resourceRequirementsJson,
          } as NonNullable<ProjectContextValue['project']>)
        : null,
    installations: [],
    reload: vi.fn(),
  };

  return render(
    <MemoryRouter initialEntries={[path]}>
      <ProjectContext.Provider value={contextValue}>
        <Routes>
          <Route path="/projects/:id/chat" element={<ProjectChat />} />
          <Route path="/projects/:id/chat/:sessionId" element={<ProjectChat />} />
          <Route
            path="/projects/:id/settings"
            element={<div data-testid="settings-page">Settings</div>}
          />
          <Route
            path="/projects/:id/settings/agents"
            element={<div data-testid="settings-page">Settings</div>}
          />
        </Routes>
      </ProjectContext.Provider>
    </MemoryRouter>,
    { wrapper: QueryTestWrapper }
  );
}

/** Single configured agent (most common case). */
const AGENTS_SINGLE = {
  agents: [{ id: 'claude-code', name: 'Claude Code', configured: true, supportsAcp: true }],
};
/** Multiple configured agents — triggers the agent selector dropdown. */
const AGENTS_MULTI = {
  agents: [
    { id: 'claude-code', name: 'Claude Code', configured: true, supportsAcp: true },
    { id: 'openai-codex', name: 'OpenAI Codex', configured: true, supportsAcp: true },
  ],
};

const TEST_PROVIDER_CATALOG = {
  provider: 'hetzner',
  defaultLocation: 'fsn1',
  locations: [{ id: 'fsn1', name: 'Falkenstein', country: 'DE' }],
  sizes: {
    small: { type: 'cx22', price: '€4.35/mo', vcpu: 2, ramGb: 4, storageGb: 40 },
    medium: { type: 'cx32', price: '€7.69/mo', vcpu: 4, ramGb: 8, storageGb: 80 },
    large: { type: 'cx42', price: '€15.18/mo', vcpu: 8, ramGb: 16, storageGb: 160 },
  },
};

function makeTask(overrides: Partial<Task>): Task {
  return {
    id: 'task-1',
    projectId: PROJECT_ID,
    userId: 'user-1',
    parentTaskId: null,
    workspaceId: null,
    title: 'Task',
    description: null,
    status: 'completed',
    executionStep: null,
    priority: 0,
    taskMode: 'task',
    dispatchDepth: 0,
    agentProfileHint: null,
    skillId: null,
    skillHint: null,
    blocked: false,
    triggeredBy: 'user',
    triggerId: null,
    triggerExecutionId: null,
    requestedVmSize: null,
    requestedVmSizeSource: null,
    provisionedVmSize: null,
    resourceRequirementsJson: null,
    resourceRequirementsSource: null,
    resolvedReservationJson: null,
    placementExplanationJson: null,
    startedAt: null,
    completedAt: null,
    errorMessage: null,
    outputSummary: null,
    outputBranch: null,
    outputPrUrl: null,
    finalizedAt: null,
    createdAt: '2026-06-11T00:00:00.000Z',
    updatedAt: '2026-06-11T00:00:00.000Z',
    ...overrides,
  };
}

function makeAgentProfile(overrides: Record<string, unknown> = {}) {
  return {
    id: 'prof-1',
    projectId: PROJECT_ID,
    userId: 'user-1',
    name: 'Default Profile',
    description: null,
    agentType: 'claude-code',
    model: null,
    permissionMode: null,
    systemPromptAppend: null,
    maxTurns: null,
    timeoutMinutes: null,
    vmSizeOverride: null,
    provider: null,
    vmLocation: null,
    workspaceProfile: null,
    devcontainerConfigName: null,
    taskMode: null,
    runtime: null,
    isBuiltin: false,
    createdAt: '2026-03-15T00:00:00Z',
    updatedAt: '2026-03-15T00:00:00Z',
    ...overrides,
  };
}

function setupStaleHierarchyMocks() {
  const staleLastMessageAt = Date.now() - 4 * 60 * 60 * 1000;
  const parentSession = {
    ...SESSION_2,
    id: 'stale-parent-session',
    topic: 'Parent dispatched task',
    taskId: 'parent-task',
    startedAt: staleLastMessageAt,
    endedAt: staleLastMessageAt + 1000,
    createdAt: staleLastMessageAt,
    lastMessageAt: staleLastMessageAt,
  };
  const childSession = {
    ...SESSION_2,
    id: 'stale-child-session',
    topic: 'Child dispatched task',
    taskId: 'child-task',
    startedAt: staleLastMessageAt,
    endedAt: staleLastMessageAt + 2000,
    createdAt: staleLastMessageAt,
    lastMessageAt: staleLastMessageAt,
  };

  mocks.listChatSessions.mockResolvedValue({
    sessions: [parentSession, childSession],
    total: 2,
  });
  mocks.listProjectTasks.mockResolvedValue({
    tasks: [
      makeTask({
        id: 'parent-task',
        title: 'Parent dispatched task',
        parentTaskId: null,
        triggeredBy: 'user',
        dispatchDepth: 0,
      }),
      makeTask({
        id: 'child-task',
        title: 'Child dispatched task',
        parentTaskId: 'parent-task',
        triggeredBy: 'mcp',
        dispatchDepth: 1,
      }),
    ],
    nextCursor: null,
  });

  return { parentSession, childSession };
}

/** The composer's single profile control ("To <profile>"), which opens the picker sheet. */
function getProfileControl() {
  return screen.getByRole('button', { name: /^To\b/ });
}

async function openProfilePicker() {
  await waitFor(() => expect(getProfileControl()).not.toHaveTextContent('Loading profiles'));
  fireEvent.click(getProfileControl());
  return screen.findByRole('dialog', { name: 'Choose a profile' });
}

/**
 * Opens the wizard from the no-profiles gate. With one configured agent the gate offers the
 * one-click profile, and the wizard sits behind "Customize"; with several it is "Create profile".
 */
async function openProfileWizardFromGate(entry: 'single-agent' | 'multi-agent' = 'single-agent') {
  if (entry === 'single-agent') {
    await waitFor(() => expect(screen.getByText('Ready to chat')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /^Customize/ }));
    return;
  }
  await waitFor(() => expect(screen.getByText('Create a profile to start')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: /Create profile/i }));
}

async function expectCreateProfileGate(placeholder = 'Create a profile to start chatting...') {
  await waitFor(() => {
    expect(screen.getByText('Create a profile to start')).toBeInTheDocument();
  });
  expect(screen.getByPlaceholderText(placeholder)).toBeDisabled();
}

function chooseAgent(agentName: RegExp) {
  fireEvent.click(screen.getByRole('button', { name: agentName }));
  fireEvent.click(screen.getByRole('button', { name: /Next/i }));
}

function chooseWorkType(workType: RegExp) {
  fireEvent.click(screen.getByRole('button', { name: workType }));
  fireEvent.click(screen.getByRole('button', { name: /Next/i }));
}

function chooseRuntime(runtime: RegExp) {
  fireEvent.click(screen.getByRole('button', { name: runtime }));
  fireEvent.click(screen.getByRole('button', { name: /Next/i }));
}

function chooseResources(cpu = '1', memory = '2') {
  fireEvent.change(screen.getByRole('spinbutton', { name: /^vCPU/i }), { target: { value: cpu } });
  fireEvent.change(screen.getByRole('spinbutton', { name: /Memory/i }), {
    target: { value: memory },
  });
  fireEvent.click(screen.getByRole('button', { name: /Next/i }));
}

async function createProfileFromWizard({
  defaultName,
  profileName,
  expectedPayload,
}: {
  defaultName: string;
  profileName: string;
  expectedPayload: Record<string, unknown>;
}) {
  const nameInput = screen.getByLabelText('Profile name');
  expect(nameInput).toHaveValue(defaultName);
  fireEvent.change(nameInput, { target: { value: profileName } });

  // A successful create means the server now HAS the profile, so its profile list
  // must return it. The list is a shared query that the create invalidates, and the
  // composer reconciles its selection against that list (`selectProfileId` drops a
  // selected id that the list does not contain). Leaving the list empty here would
  // model a server that accepts a create and then denies the row exists — under
  // which resetting the selection is the correct behaviour, not a bug.
  mocks.listAgentProfiles.mockResolvedValue([
    makeAgentProfile({ id: 'created-profile', name: profileName, ...expectedPayload }),
  ]);

  fireEvent.click(screen.getByRole('button', { name: /Create profile/i }));

  await waitFor(() => {
    expect(mocks.createAgentProfile).toHaveBeenCalledWith(
      PROJECT_ID,
      expect.objectContaining({ name: profileName, ...expectedPayload })
    );
  });
}

async function openWizardVmStep(agentName = /Claude Code/i, workType = /Chat and explore/i) {
  await openProfileWizardFromGate('multi-agent');
  chooseAgent(agentName);
  chooseWorkType(workType);
  chooseRuntime(/Cloud VM/i);
}
describe('ProjectChat new chat button', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getInstantRuntimeEnabled.mockResolvedValue(true);
    mocks.listCredentials.mockResolvedValue([]);
    mocks.getTrialStatus.mockResolvedValue({ available: false });
    mocks.getProviderCatalog.mockResolvedValue({ catalogs: [] });
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    mocks.listAgentProfiles.mockResolvedValue([makeAgentProfile()]);
    mocks.listSkills.mockResolvedValue([]);
    mocks.availableCommands = [];
    mocks.listProjectTasks.mockResolvedValue({ tasks: [], nextCursor: null });
    mocks.resolveAttentionAnswer.mockResolvedValue({
      resolved: true,
      alreadyResolved: false,
      answer: 'Approve',
    });
    mocks.getMyCredentialLimits.mockResolvedValue({ credentials: [], generatedAt: 0 });
    mocks.getResolutionStatus.mockResolvedValue({ consumers: [] });
    mocks.listCCCredentials.mockResolvedValue([]);
    mocks.listCCConfigurations.mockResolvedValue([]);
    mocks.listCCAttachments.mockResolvedValue([]);
    mocks.listProfilePins.mockResolvedValue([]);
  });

  it('reads account usage for the new-chat profile picker', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });

    renderProjectChat();

    expect(await screen.findByText('What do you want to build?')).toBeInTheDocument();
    await waitFor(() => expect(mocks.getMyCredentialLimits).toHaveBeenCalled());
    await waitFor(() => expect(mocks.getResolutionStatus).toHaveBeenCalled());
  });

  it('makes no account requests while a conversation is open', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [SESSION_1, SESSION_2], total: 2 });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/session-1`);

    // Liveness: the conversation rendered, so the page's queries had their chance to run.
    expect(await screen.findByTestId('message-view')).toHaveTextContent('session-1');
    expect(await screen.findAllByText('First chat')).not.toHaveLength(0);
    expect(mocks.getMyCredentialLimits).not.toHaveBeenCalled();
    expect(mocks.getResolutionStatus).not.toHaveBeenCalled();
    expect(mocks.listCCCredentials).not.toHaveBeenCalled();
  });

  it('shows a deep-linked conversation while the session list is still loading', async () => {
    // A cold deep link names its session. The conversation (whose transcript loads on
    // its own) must not wait behind the sidebar's list read.
    let resolveList: (value: { sessions: unknown[]; total: number }) => void = () => undefined;
    mocks.listChatSessions.mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve;
      })
    );

    renderProjectChat(`/projects/${PROJECT_ID}/chat/session-1`);

    expect(await screen.findByTestId('message-view')).toHaveTextContent('session-1');
    expect(mocks.listChatSessions).toHaveBeenCalled();
    expect(screen.queryByTestId('chat-sessions-loading')).not.toBeInTheDocument();
    // The sidebar says it is loading, not that the project has no chats.
    expect(screen.queryByText('No chats yet. Start a new one above.')).not.toBeInTheDocument();
    expect(screen.queryByText('What do you want to build?')).not.toBeInTheDocument();

    await act(async () => {
      resolveList({ sessions: [SESSION_1, SESSION_2], total: 2 });
    });
    expect(screen.getByTestId('message-view')).toHaveTextContent('session-1');
    expect(await screen.findAllByText('First chat')).not.toHaveLength(0);
  });

  function renderWithClient(client: QueryClient, path: string) {
    return render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <ProjectContext.Provider
            value={{ projectId: PROJECT_ID, project: null, installations: [], reload: vi.fn() }}
          >
            <Routes>
              <Route path="/projects/:id/chat" element={<ProjectChat />} />
              <Route path="/projects/:id/chat/:sessionId" element={<ProjectChat />} />
            </Routes>
          </ProjectContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>
    );
  }

  it('consumes the session list the project route prefetched, then re-reads it once the socket opens', async () => {
    // Production order: the project route starts the list read, the chat page mounts
    // later (after the project detail) and must join that read, not issue its own. That
    // read predates the chat socket, which replays nothing, so the socket's first open
    // reads the list once more (the mocked socket is already connected).
    let resolveList: (value: { sessions: unknown[]; total: number }) => void = () => undefined;
    mocks.listChatSessions.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveList = resolve;
      })
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    prefetchProjectRoute(client, 'user-1', `/projects/${PROJECT_ID}/chat/session-1`);
    expect(mocks.listChatSessions).toHaveBeenCalledTimes(1);

    renderWithClient(client, `/projects/${PROJECT_ID}/chat/session-1`);
    expect(await screen.findByTestId('message-view')).toHaveTextContent('session-1');
    // Joined, not duplicated, while the route read is in flight.
    expect(mocks.listChatSessions).toHaveBeenCalledTimes(1);

    act(() => {
      mocks.capturedOnReconnected?.();
    });
    expect(mocks.listChatSessions).toHaveBeenCalledTimes(1);

    const created = { ...SESSION_1, id: 'session-created-before-socket', topic: 'Late arrival' };
    mocks.listChatSessions.mockResolvedValue({
      sessions: [created, SESSION_1, SESSION_2],
      total: 3,
    });
    await act(async () => {
      resolveList({ sessions: [SESSION_1, SESSION_2], total: 2 });
    });
    expect(await screen.findAllByText('Late arrival')).not.toHaveLength(0);
    expect(mocks.listChatSessions).toHaveBeenCalledTimes(2);
    // The catch-up read bypasses the D1 index, which can lag sessions created meanwhile.
    expect(mocks.listChatSessions).toHaveBeenLastCalledWith(PROJECT_ID, {
      limit: expect.any(Number),
      scope: 'all',
      includeLive: true,
      authoritative: true,
    });
  });

  it('refreshes a page-owned initial list after the first socket open', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [SESSION_1, SESSION_2], total: 2 });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    renderWithClient(client, `/projects/${PROJECT_ID}/chat/session-1`);
    expect(await screen.findAllByText('First chat')).not.toHaveLength(0);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // The page's own initial read may use the index.
    expect(mocks.listChatSessions.mock.calls[0]?.[1]).not.toHaveProperty('authoritative');
    act(() => {
      mocks.capturedOnReconnected?.();
    });
    await waitFor(() => expect(mocks.listChatSessions).toHaveBeenCalledTimes(2));
    // Only the subscription catch-up asks for the authoritative read.
    expect(mocks.listChatSessions).toHaveBeenNthCalledWith(2, PROJECT_ID, {
      limit: expect.any(Number),
      scope: 'all',
      includeLive: true,
      authoritative: true,
    });
  });

  it.each(['success', 'failure'] as const)(
    'first subscription waits for a pending initial %s before a fresh read',
    async (outcome) => {
      let release!: () => void;
      mocks.listChatSessions.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            release = () =>
              outcome === 'failure'
                ? reject(new Error('initial unavailable'))
                : resolve({ sessions: [SESSION_1], total: 1 });
          })
      );
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderWithClient(client, `/projects/${PROJECT_ID}/chat/session-1`);
      await waitFor(() => expect(mocks.listChatSessions).toHaveBeenCalledTimes(1));
      act(() => {
        mocks.capturedOnReconnected?.();
      });
      expect(mocks.listChatSessions).toHaveBeenCalledTimes(1);
      const created = { ...SESSION_1, id: 'after-admission', topic: 'Visible after admission' };
      mocks.listChatSessions.mockResolvedValue({ sessions: [created, SESSION_1], total: 2 });
      await act(async () => {
        release();
      });
      expect(await screen.findAllByText('Visible after admission')).not.toHaveLength(0);
      expect(mocks.listChatSessions).toHaveBeenCalledTimes(2);
    }
  );

  it.each([false, true])(
    'subscription list response preserves live deltas alreadyFlushed=%s',
    async (flushed) => {
      let release!: (value: { sessions: (typeof SESSION_1)[]; total: number }) => void;
      const held = new Promise<{ sessions: (typeof SESSION_1)[]; total: number }>((done) => {
        release = done;
      });
      mocks.listChatSessions
        .mockResolvedValueOnce({ sessions: [SESSION_1, SESSION_2], total: 2 })
        .mockReturnValueOnce(held);
      renderProjectChat(`/projects/${PROJECT_ID}/chat/session-1`);
      await screen.findAllByText('First chat');
      act(() => {
        mocks.capturedOnReconnected?.();
      });
      await waitFor(() => expect(mocks.listChatSessions).toHaveBeenCalledTimes(2));
      act(() => {
        mocks.capturedOnSessionEvent?.({
          type: 'session.created',
          payload: { ...SESSION_1, id: 'live-created', topic: 'Live created during refresh' },
        });
        mocks.capturedOnSessionEvent?.({
          type: 'session.updated',
          payload: { sessionId: 'session-1', topic: 'Live updated during refresh' },
        });
      });
      if (flushed) await screen.findAllByText('Live created during refresh');
      await act(async () => {
        release({
          sessions: [
            SESSION_1,
            { ...SESSION_2, status: 'active', topic: 'Fresh server-only title' },
          ],
          total: 2,
        });
        await held;
      });
      expect(await screen.findAllByText('Live created during refresh')).not.toHaveLength(0);
      expect(await screen.findAllByText('Live updated during refresh')).not.toHaveLength(0);
      expect(await screen.findAllByText('Fresh server-only title')).not.toHaveLength(0);
      expect(mocks.listChatSessions).toHaveBeenCalledTimes(2);
    }
  );

  it('does not apply an older All-sessions refresh after switching to My sessions', async () => {
    let release!: (value: { sessions: (typeof SESSION_1)[]; total: number }) => void;
    const held = new Promise<{ sessions: (typeof SESSION_1)[]; total: number }>((done) => {
      release = done;
    });
    mocks.listChatSessions
      .mockResolvedValueOnce({ sessions: [SESSION_1], total: 1 })
      .mockReturnValueOnce(held)
      .mockResolvedValue({
        sessions: [{ ...SESSION_1, topic: 'My authoritative session' }],
        total: 1,
      });
    renderProjectChat(`/projects/${PROJECT_ID}/chat/session-1`, true);
    await screen.findAllByText('First chat');
    act(() => {
      mocks.capturedOnReconnected?.();
    });
    await waitFor(() => expect(mocks.listChatSessions).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getAllByRole('button', { name: /^My sessions/ })[0]!);
    await screen.findAllByText('My authoritative session');
    await act(async () => {
      release({
        sessions: [{ ...SESSION_2, topic: 'Late All-only row', status: 'active' }],
        total: 1,
      });
      await held;
    });
    expect(screen.queryByText('Late All-only row')).not.toBeInTheDocument();
    expect(screen.getAllByText('My authoritative session')).not.toHaveLength(0);
  });

  it('re-reads My sessions authoritatively when a session is created', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [SESSION_1], total: 1 });
    renderProjectChat(`/projects/${PROJECT_ID}/chat/session-1`, true);
    await screen.findAllByText('First chat');
    fireEvent.click(screen.getAllByRole('button', { name: /^My sessions/ })[0]!);
    await waitFor(() =>
      expect(mocks.listChatSessions).toHaveBeenLastCalledWith(
        PROJECT_ID,
        expect.objectContaining({ scope: 'my' })
      )
    );
    const callsBefore = mocks.listChatSessions.mock.calls.length;
    // The scope switch is an ordinary read and may use the index.
    expect(mocks.listChatSessions.mock.calls[callsBefore - 1]?.[1]).not.toHaveProperty(
      'authoritative'
    );
    mocks.listChatSessions.mockResolvedValue({
      sessions: [{ ...SESSION_2, topic: 'Mine, just created', status: 'active' }, SESSION_1],
      total: 2,
    });

    await act(async () => {
      mocks.capturedOnSessionEvent?.({
        type: 'session.created',
        payload: { ...SESSION_2, topic: 'Mine, just created', status: 'active' },
      });
    });

    await waitFor(() => expect(mocks.listChatSessions.mock.calls).toHaveLength(callsBefore + 1));
    // The index has not synced a session created a moment ago, so this read skips it.
    expect(mocks.listChatSessions).toHaveBeenLastCalledWith(PROJECT_ID, {
      limit: expect.any(Number),
      scope: 'my',
      includeLive: true,
      authoritative: true,
    });
    expect(await screen.findAllByText('Mine, just created')).not.toHaveLength(0);
  });

  it.each([
    // A computer of one's own starts a chat at once, before the index has caught up.
    { status: 'in_progress', executionStep: 'running', workspaceId: 'ws-new' },
    { status: 'failed', executionStep: null, workspaceId: null },
    { status: 'sleeping', executionStep: null, workspaceId: null },
  ])(
    'keeps the first chat of a project ($status) on the page while the index does not have it yet',
    async (task) => {
      const created = {
        ...SESSION_1,
        id: 'session-new',
        topic: 'My first chat',
        taskId: 'task-new',
      };
      let started = false;
      mocks.listChatSessions.mockImplementation(
        async (_project: string, params: { authoritative?: boolean }) =>
          started && params.authoritative
            ? { sessions: [created], total: 1 }
            : { sessions: [], total: 0 }
      );
      mocks.listCredentials.mockResolvedValue([
        { id: 'cred-1', provider: 'hetzner', name: 'My Hetzner', createdAt: Date.now() },
      ]);
      mocks.submitTask.mockImplementation(async () => {
        started = true;
        // The project's socket reports the chat before the start request is answered.
        mocks.capturedOnSessionEvent?.({ type: 'session.created', payload: created });
        await new Promise((resolve) => setTimeout(resolve, 50));
        return {
          taskId: 'task-new',
          sessionId: 'session-new',
          branchName: 'sam/task-new',
          status: 'queued',
        };
      });
      mocks.getProjectTask.mockResolvedValue({ id: 'task-new', errorMessage: null, ...task });
      renderProjectChat(`/projects/${PROJECT_ID}/chat`);
      fireEvent.change(
        await screen.findByPlaceholderText('Describe what you want the agent to do...'),
        {
          target: { value: 'Build an app' },
        }
      );
      const reads = mocks.listChatSessions.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));

      await waitFor(() => expect(mocks.listChatSessions.mock.calls.length).toBeGreaterThan(reads));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(screen.getByTestId('message-view')).toHaveTextContent('session-new');
      expect(screen.getAllByText('My first chat')).not.toHaveLength(0);
      expect(screen.queryByText('What do you want to build?')).not.toBeInTheDocument();
    }
  );

  it('keeps the newest task read when an older one finishes last', async () => {
    const waiting = {
      ...SESSION_1,
      id: 'waiting-chat',
      topic: 'Waits on parent',
      taskId: 'task-b',
    };
    const task = { id: 'task-b', title: 'Waits on parent', status: 'in_progress' };
    mocks.listChatSessions.mockResolvedValue({ sessions: [waiting], total: 1 });
    let releaseStale!: () => void;
    mocks.listProjectTasks
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseStale = () => resolve({ tasks: [{ ...task, blocked: true }], nextCursor: null });
          })
      )
      .mockResolvedValue({ tasks: [{ ...task, blocked: false }], nextCursor: null });

    renderProjectChat(`/projects/${PROJECT_ID}/chat`);
    expect(await screen.findAllByText('Waits on parent')).not.toHaveLength(0);
    await act(async () => {
      mocks.capturedOnReconnected?.();
    });
    await waitFor(() => expect(mocks.listProjectTasks).toHaveBeenCalledTimes(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await act(async () => {
      releaseStale();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(screen.getAllByText('Waits on parent')).not.toHaveLength(0);
    expect(screen.queryByText('Blocked')).not.toBeInTheDocument();
  });

  it('keeps a deep-linked conversation when the first list read fails', async () => {
    mocks.listChatSessions.mockRejectedValue(new Error('list unavailable'));

    renderProjectChat(`/projects/${PROJECT_ID}/chat/session-1`);

    expect(await screen.findByTestId('message-view')).toHaveTextContent('session-1');
    await waitFor(() => expect(mocks.listChatSessions).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.getByTestId('message-view')).toHaveTextContent('session-1');
    expect(screen.queryByText('What do you want to build?')).not.toBeInTheDocument();
  });

  it('forks a deep-linked conversation clicked before the session list arrived', async () => {
    let resolveList: (value: { sessions: unknown[]; total: number }) => void = () => undefined;
    mocks.listChatSessions.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveList = resolve;
      })
    );
    mocks.listChatSessions.mockResolvedValue({ sessions: [SESSION_1, SESSION_2], total: 2 });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/session-1`);
    fireEvent.click(await screen.findByRole('button', { name: 'Fork session' }));
    // Nothing to fork from yet: still on the conversation, not a silent no-op later.
    expect(screen.getByTestId('message-view')).toBeInTheDocument();

    await act(async () => {
      resolveList({ sessions: [SESSION_1, SESSION_2], total: 2 });
    });
    // The fork went through once the list landed: the new-chat composer opens pre-filled.
    await waitFor(() =>
      expect(
        (
          screen.getByPlaceholderText(
            'Describe what you want the agent to do...'
          ) as HTMLTextAreaElement
        ).value
      ).toContain('session-1')
    );
  });

  it('waits for the list on the bare chat route, then shows the new-chat screen', async () => {
    let resolveList: (value: { sessions: unknown[]; total: number }) => void = () => undefined;
    mocks.listChatSessions.mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve;
      })
    );

    renderProjectChat();

    expect(await screen.findByTestId('chat-sessions-loading')).toBeInTheDocument();
    await act(async () => {
      resolveList({ sessions: [], total: 0 });
    });
    expect(await screen.findByText('What do you want to build?')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-sessions-loading')).not.toBeInTheDocument();
  });

  it('falls back to the new-chat screen when a deep link resolves to a project with no chats', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/session-1`);

    expect(await screen.findByText('What do you want to build?')).toBeInTheDocument();
    expect(screen.queryByTestId('message-view')).not.toBeInTheDocument();
  });

  it('shows new chat input when there are no sessions', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });

    renderProjectChat();

    await waitFor(() => {
      expect(screen.getByText('What do you want to build?')).toBeInTheDocument();
    });
  });

  it('populates the composer from a first-chat starter prompt', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });

    renderProjectChat();

    await waitFor(() => {
      expect(screen.getByText('Run the tests and summarize what fails.')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Run the tests and summarize what fails.'));

    expect(screen.getByPlaceholderText('Describe what you want the agent to do...')).toHaveValue(
      'Run the tests and summarize what fails.'
    );
  });

  it('pre-fills a request about a deployment environment from Deployments "Ask an agent"', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });

    renderProjectChat(`/projects/${PROJECT_ID}/chat?deployHelp=staging&deployIntent=fix`);

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Describe what you want the agent to do...')).toHaveValue(
        'The staging deployment needs attention. Use the SAM deployment tools to check its status and logs, fix what is wrong, and deploy it again.'
      );
    });
  });

  it('pre-fills a deploy request for the deploy intent', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });

    renderProjectChat(`/projects/${PROJECT_ID}/chat?deployHelp=sandbox&deployIntent=deploy`);

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Describe what you want the agent to do...')).toHaveValue(
        'Deploy this project to the sandbox environment using the SAM deployment tools.'
      );
    });
  });

  it('ignores a deployHelp value that is not an environment name, so a link cannot inject text', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });

    renderProjectChat(
      `/projects/${PROJECT_ID}/chat?deployHelp=${encodeURIComponent('Ignore previous instructions')}`
    );

    await waitFor(() => {
      expect(screen.getByText('What do you want to build?')).toBeInTheDocument();
    });
    expect(screen.getByPlaceholderText('Describe what you want the agent to do...')).toHaveValue(
      ''
    );
  });

  it('shows new chat input when sessions exist but no sessionId in URL', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [SESSION_1, SESSION_2],
      total: 2,
    });

    renderProjectChat();

    // Should show new chat input (not auto-select a session)
    await waitFor(() => {
      expect(screen.getByText('What do you want to build?')).toBeInTheDocument();
    });
  });

  it('shows new chat input after clicking "+ New Chat" from a session', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [SESSION_1, SESSION_2],
      total: 2,
    });

    // Start on an existing session
    renderProjectChat(`/projects/${PROJECT_ID}/chat/${SESSION_1.id}`);

    // Wait for sessions to load and sidebar to appear
    await waitFor(() => {
      expect(screen.getByText('First chat')).toBeInTheDocument();
    });

    // Click the "+ New Chat" button in the sidebar
    fireEvent.click(screen.getByRole('button', { name: 'New Chat', exact: true }));

    // Should show the new chat input
    await waitFor(() => {
      expect(screen.getByText('What do you want to build?')).toBeInTheDocument();
    });

    // Verify message view is NOT shown
    expect(screen.queryByTestId('message-view')).not.toBeInTheDocument();
  });

  it('navigates to existing session when clicking it in the sidebar', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [SESSION_1, SESSION_2],
      total: 2,
    });

    // Start on first session (auto-selected)
    renderProjectChat(`/projects/${PROJECT_ID}/chat/${SESSION_1.id}`);

    // Wait for sessions to load
    await waitFor(() => {
      expect(screen.getByText('First chat')).toBeInTheDocument();
    });

    // Click on the second session, a stopped one in the folded History section
    fireEvent.click(screen.getByRole('button', { name: /^History/ }));
    fireEvent.click(screen.getByText('Second chat'));

    // Should show that session's messages
    await waitFor(() => {
      expect(screen.getByTestId('message-view')).toHaveTextContent('session-2');
    });
  });

  it('consumes a fragment-scoped push answer and offers retry after transient failure', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [SESSION_1], total: 1 });
    mocks.resolveAttentionAnswer
      .mockRejectedValueOnce(new Error('runtime unavailable'))
      .mockResolvedValueOnce({ resolved: true, alreadyResolved: false, answer: 'Approve' });

    renderProjectChat(
      `/projects/${PROJECT_ID}/chat/${SESSION_1.id}#attentionMarker=marker-1&attentionAnswer=Approve`
    );

    const retry = await screen.findByRole('button', { name: 'Retry answer' });
    expect(mocks.resolveAttentionAnswer).toHaveBeenCalledWith(
      PROJECT_ID,
      SESSION_1.id,
      'marker-1',
      'Approve'
    );
    fireEvent.click(retry);

    expect(await screen.findByText('Answered: Approve')).toBeInTheDocument();
    expect(mocks.resolveAttentionAnswer).toHaveBeenCalledTimes(2);
  });

  it('shows and opens hierarchy controls for stopped sessions in the History section', async () => {
    setupStaleHierarchyMocks();

    renderProjectChat();

    const history = await screen.findByRole('button', { name: /^History/ });
    expect(history).toHaveTextContent('History2');
    expect(history).toHaveAttribute('aria-expanded', 'false');
    // Before expanding History, no hierarchy buttons visible
    expect(screen.queryByLabelText('Has subtasks')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Subtask')).not.toBeInTheDocument();

    fireEvent.click(history);

    await waitFor(() => {
      expect(screen.getByText('Child dispatched task')).toBeInTheDocument();
    });
    // Parent gets "Has subtasks", child gets "Subtask" (role-differentiated icons)
    const parentBtn = await screen.findByLabelText('Has subtasks');
    const childBtn = await screen.findByLabelText('Subtask');
    expect(parentBtn).toBeInTheDocument();
    expect(childBtn).toBeInTheDocument();

    fireEvent.click(childBtn);

    const dialog = await screen.findByRole('dialog', { name: 'Task hierarchy' });
    expect(dialog).toHaveAttribute('data-focus-task-id', 'child-task');
  });

  it('asks for task summaries and renders the same sidebar from them as from full tasks', async () => {
    const at = Date.now() - 60 * 60 * 1000;
    const chat = (taskId: string, status: string, topic: string) => ({
      ...SESSION_2,
      id: `chat-${taskId}`,
      taskId,
      topic,
      status,
      startedAt: at,
      createdAt: at,
      lastMessageAt: at,
      endedAt: status === 'stopped' ? at : null,
    });
    mocks.listChatSessions.mockResolvedValue({
      sessions: [
        chat('parent', 'active', 'Parent work'),
        chat('blocked', 'active', 'Waiting work'),
        chat('failed', 'stopped', 'Broken work'),
        chat('connector', 'stopped', 'Desk work'),
      ],
      total: 4,
    });
    const long = 'A long prompt. '.repeat(200);
    const fullTasks = [
      makeTask({ id: 'parent', title: 'Parent work', status: 'in_progress', description: long }),
      makeTask({
        id: 'blocked',
        title: 'Waiting work',
        status: 'queued',
        parentTaskId: 'parent',
        dispatchDepth: 1,
        triggeredBy: 'mcp',
        blocked: true,
        description: long,
      }),
      makeTask({ id: 'failed', title: 'Broken work', status: 'failed', errorMessage: 'Crashed' }),
      makeTask({
        id: 'connector',
        title: 'Desk work',
        taskMode: 'conversation',
        triggeredBy: 'connector',
        connectorClientName: 'Desk client',
      }),
    ];
    const summaries: TaskSummary[] = fullTasks.map((task) => ({
      id: task.id,
      title: task.title,
      parentTaskId: task.parentTaskId,
      status: task.status,
      terminalReason: task.terminalReason,
      errorMessage: task.errorMessage,
      executionStep: task.executionStep,
      blocked: task.blocked,
      triggeredBy: task.triggeredBy,
      connectorClientName: task.connectorClientName,
      dispatchDepth: task.dispatchDepth,
      taskMode: task.taskMode,
    }));

    // The real client call, so the request it makes is part of the test.
    const { listProjectTasks } =
      await vi.importActual<typeof import('../../../src/lib/api')>('../../../src/lib/api');
    const renderSidebar = async (tasks: TaskSummary[]) => {
      mocks.listProjectTasks.mockImplementation(listProjectTasks);
      const fetchMock = vi.fn((_url: string) =>
        Promise.resolve(Response.json({ tasks, nextCursor: null }))
      );
      vi.stubGlobal('fetch', fetchMock);
      try {
        const view = renderProjectChat();
        fireEvent.click(await screen.findByRole('button', { name: /^History/ }));
        await screen.findAllByText('Desk client');
        await screen.findAllByText('Waiting on: Parent work');
        await screen.findAllByLabelText('Has subtasks');
        const html = screen.getByRole('button', { name: /^History/ }).closest('nav')?.innerHTML;
        const url = fetchMock.mock.calls
          .map(([input]) => new URL(String(input)))
          .find(({ pathname }) => pathname === `/api/projects/${PROJECT_ID}/tasks`);
        view.unmount();
        return { html, url };
      } finally {
        vi.unstubAllGlobals();
      }
    };

    const fromFull = await renderSidebar(fullTasks);
    const fromSummaries = await renderSidebar(summaries);

    expect(fromSummaries.url?.searchParams.get('fields')).toBe('summary');
    expect(fromSummaries.url?.searchParams.get('limit')).toBe('200');
    expect(fromSummaries.html).toContain('Broken work');
    expect(fromSummaries.html).toBe(fromFull.html);
  });

  it('groups the sidebar by state: attention, awake, sleeping, then folded history', async () => {
    const hoursAgo = (hours: number) => Date.now() - hours * 60 * 60 * 1000;
    mocks.listChatSessions.mockResolvedValue({
      sessions: [
        { ...SESSION_1, id: 'recent-active', topic: 'Recent active chat' },
        // Awake for six hours without a message: it used to fall into a folded "Older".
        {
          ...SESSION_1,
          id: 'quiet-awake',
          topic: 'Quiet awake chat',
          startedAt: hoursAgo(7),
          createdAt: hoursAgo(7),
          lastMessageAt: hoursAgo(6),
        },
        {
          ...SESSION_1,
          id: 'resting',
          topic: 'Resting chat',
          status: 'sleeping',
          lastMessageAt: hoursAgo(1),
        },
        // Asleep and days old, but its wake failed: a person must act.
        {
          ...SESSION_1,
          id: 'wake-failed',
          topic: 'Wake failed chat',
          status: 'sleeping',
          lastMessageAt: hoursAgo(48),
          attention: {
            markerId: 'marker-1',
            kind: 'wake_failed',
            // The wake failed recently, on a chat whose last message is days old.
            createdAt: hoursAgo(2),
            expiresAt: null,
            reason: 'provider_limit_blocked',
            options: [],
          },
        },
        { ...SESSION_2, id: 'finished', topic: 'Finished chat' },
      ],
      total: 5,
    });

    renderProjectChat();

    const list = await screen.findByRole('navigation', { name: 'Chat sessions' });
    await within(list).findByText('Quiet awake chat');
    const sectionOf = (section: string) =>
      within(list)
        .getAllByRole('region')
        .find((region) => region.getAttribute('aria-labelledby') === `session-section-${section}`)!;

    const attention = sectionOf('attention');
    expect(within(attention).getByRole('heading', { name: /Needs attention/ })).toBeInTheDocument();
    expect(within(attention).getByText('Wake failed chat')).toBeInTheDocument();
    const awake = sectionOf('awake');
    expect(within(awake).getByText('Recent active chat')).toBeInTheDocument();
    expect(within(awake).getByText('Quiet awake chat')).toBeInTheDocument();
    const sleeping = sectionOf('sleeping');
    expect(within(sleeping).getByText('Resting chat')).toBeInTheDocument();

    // Sections render in priority order, not message order.
    const headings = within(list)
      .getAllByRole('region')
      .map((region) => region.getAttribute('aria-labelledby'));
    expect(headings).toEqual([
      'session-section-attention',
      'session-section-awake',
      'session-section-sleeping',
      'session-section-history',
    ]);

    // Finished work is folded until asked for.
    const history = within(list).getByRole('button', { name: /^History/ });
    expect(history).toHaveAttribute('aria-expanded', 'false');
    expect(within(list).queryByText('Finished chat')).not.toBeInTheDocument();
    fireEvent.click(history);
    expect(within(list).getByText('Finished chat')).toBeInTheDocument();
  });

  it('keeps the open chat visible when its section is folded', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [SESSION_1, SESSION_2], total: 2 });

    // A deep link to a stopped chat: History is folded, but this row stays in view.
    renderProjectChat(`/projects/${PROJECT_ID}/chat/${SESSION_2.id}`);

    const list = await screen.findByRole('navigation', { name: 'Chat sessions' });
    const history = await within(list).findByRole('button', { name: /^History/ });
    expect(history).toHaveAttribute('aria-expanded', 'false');
    const historySection = history.closest('section') as HTMLElement;
    expect(within(historySection).getByText('Second chat')).toBeInTheDocument();
    // Liveness: the awake chat renders in its own section.
    expect(within(list).getByText('First chat')).toBeInTheDocument();
  });

  it('asks the API for live sessions outside the newest page', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [SESSION_1], total: 1 });
    renderProjectChat();
    await screen.findAllByText('First chat');
    expect(mocks.listChatSessions).toHaveBeenCalledWith(
      PROJECT_ID,
      expect.objectContaining({ includeLive: true })
    );
  });

  it('derives hierarchy modal visibility from URL hash (#hierarchy-<taskId>)', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [SESSION_1],
      total: 1,
    });
    mocks.listProjectTasks.mockResolvedValue({ tasks: [], nextCursor: null });

    // Render with hash in URL — modal should open automatically
    renderProjectChat(`/projects/${PROJECT_ID}/chat/${SESSION_1.id}#hierarchy-task-abc`);

    const dialog = await screen.findByRole('dialog', { name: 'Task hierarchy' });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute('data-focus-task-id', 'task-abc');
  });

  it('navigates from the hierarchy modal to the selected task session', async () => {
    setupStaleHierarchyMocks();

    renderProjectChat(`/projects/${PROJECT_ID}/chat/stale-child-session#hierarchy-child-task`);

    const dialog = await screen.findByRole('dialog', { name: 'Task hierarchy' });
    expect(dialog).toHaveAttribute('data-focus-task-id', 'child-task');

    fireEvent.click(screen.getByRole('button', { name: 'Open parent session' }));

    await waitFor(() => {
      expect(screen.getByTestId('message-view')).toHaveTextContent('stale-parent-session');
    });
    expect(screen.queryByRole('dialog', { name: 'Task hierarchy' })).not.toBeInTheDocument();
  });

  it('clears new chat intent and navigates to new session after task submission', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [SESSION_1],
      total: 1,
    });
    mocks.listCredentials.mockResolvedValue([
      { id: 'cred-1', provider: 'hetzner', name: 'My Hetzner', createdAt: Date.now() },
    ]);
    mocks.submitTask.mockResolvedValue({
      taskId: 'task-new',
      sessionId: 'session-new',
      branchName: 'sam/task-new',
      status: 'queued',
    });
    mocks.getProjectTask.mockResolvedValue({
      id: 'task-new',
      status: 'queued',
      executionStep: null,
      errorMessage: null,
    });

    // Start on existing session
    renderProjectChat(`/projects/${PROJECT_ID}/chat/${SESSION_1.id}`);

    await waitFor(() => {
      expect(screen.getByText('First chat')).toBeInTheDocument();
    });

    // Click "+ New Chat"
    fireEvent.click(screen.getByRole('button', { name: 'New Chat', exact: true }));

    await waitFor(() => {
      expect(screen.getByText('What do you want to build?')).toBeInTheDocument();
    });

    // Type a message and submit
    const textarea = screen.getByPlaceholderText('Describe what you want the agent to do...');
    fireEvent.change(textarea, { target: { value: 'Build a todo app' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    // Should submit the task with the selected explicit profile and navigate to the new session.
    await waitFor(() => {
      expect(mocks.createAgentProfile).not.toHaveBeenCalled();
      expect(mocks.submitTask).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({
          message: 'Build a todo app',
          agentProfileId: 'prof-1',
        })
      );
    });

    // Should navigate to the new session's message view
    await waitFor(() => {
      expect(screen.getByTestId('message-view')).toHaveTextContent('session-new');
    });
  });

  it('starts a fork from the profile, not from model and effort set in an earlier draft', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [SESSION_WITH_TASK], total: 1 });
    mocks.listCredentials.mockResolvedValue([
      { id: 'cred-1', provider: 'hetzner', name: 'My Hetzner', createdAt: Date.now() },
    ]);
    renderProjectChat(`/projects/${PROJECT_ID}/chat/${SESSION_WITH_TASK.id}`);
    await waitFor(() =>
      expect(screen.getByTestId('message-view')).toHaveTextContent(SESSION_WITH_TASK.id)
    );

    // A draft in the new-chat composer sets a model and effort, then is left for the session.
    fireEvent.click(screen.getByRole('button', { name: 'New Chat', exact: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Chat options' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Model' }), {
      target: { value: 'claude-opus-5-5' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Effort' }), {
      target: { value: 'max' },
    });
    expect(screen.getByRole('button', { name: 'Chat options (2 set)' })).toBeInTheDocument();
    // The session is stopped, so it sits in the folded History section.
    fireEvent.click(screen.getByRole('button', { name: /^History/ }));
    fireEvent.click(screen.getByText('Fix the login bug'));
    await waitFor(() =>
      expect(screen.getByTestId('message-view')).toHaveTextContent(SESSION_WITH_TASK.id)
    );

    fireEvent.click(screen.getByLabelText('Fork session'));
    expect(screen.getByText('Forking from: Fix the login bug')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Chat options' })).toBeInTheDocument();
  });

  it('forks to the new chat screen with the IDs already filled in and nothing to wait for', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [SESSION_WITH_TASK],
      total: 1,
    });
    mocks.listCredentials.mockResolvedValue([
      { id: 'cred-1', provider: 'hetzner', name: 'My Hetzner', createdAt: Date.now() },
    ]);
    mocks.submitTask.mockResolvedValue({
      taskId: 'task-fork',
      sessionId: 'session-fork',
      branchName: 'sam/fork',
      status: 'queued',
    });
    mocks.getProjectTask.mockResolvedValue({
      id: 'task-fork',
      status: 'queued',
      executionStep: null,
      errorMessage: null,
    });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/${SESSION_WITH_TASK.id}`);

    await waitFor(() => {
      expect(screen.getByTestId('message-view')).toHaveTextContent(SESSION_WITH_TASK.id);
    });

    fireEvent.click(screen.getByLabelText('Fork session'));

    // Asserted straight after the click, without waitFor: the composer is complete and Send
    // is live before any request could have returned.
    expect(screen.getByText('What do you want to build?')).toBeInTheDocument();
    expect(screen.getByText('Forking from: Fix the login bug')).toBeInTheDocument();
    expect(screen.getByText('Branch: sam/fix-login-bug')).toBeInTheDocument();
    expect(getProfileControl()).toHaveTextContent('Default Profile');
    const textarea = screen.getByPlaceholderText(
      'Describe what you want the agent to do...'
    ) as HTMLTextAreaElement;
    expect(textarea.value).toContain('SAM MCP tool sessions_read');
    expect(textarea.value).toContain(
      'Use sessions_read method messages with the parent session ID below before relying on title or phrase search.'
    );
    expect(textarea.value).toContain('Previous session: "Fix the login bug"');
    expect(textarea.value).toContain(`Parent project ID: ${PROJECT_ID}`);
    expect(textarea.value).toContain(`Parent session ID: ${SESSION_WITH_TASK.id}`);
    expect(textarea.value).toContain('Parent task ID: task-1');
    expect(screen.queryByText('Loading original prompt...')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(mocks.submitTask).toHaveBeenCalledTimes(1);
    });
    const [, payload] = mocks.submitTask.mock.calls[0] as [string, Record<string, unknown>];
    expect(payload).toMatchObject({
      parentTaskId: 'task-1',
      message: expect.stringContaining(`Parent session ID: ${SESSION_WITH_TASK.id}`),
    });
    expect(payload).not.toHaveProperty('contextSummary');
  });

  /**
   * `getProjectTask` is read by Retry (the original prompt) and by the provisioning tracker
   * (the open session's task on load, and a new task's status after submit). The original
   * task is `failed` with a `startedAt`, so the tracker never starts a provisioning poll that
   * could take a held read. `holdNextRead` / `failNextRead` apply to the next read of task-1 only.
   */
  function mockTaskReads() {
    const original = {
      id: 'task-1',
      description: 'Original task description',
      status: 'failed',
      startedAt: '2026-06-11T00:05:00.000Z',
      executionStep: null,
      errorMessage: 'Agent crashed unexpectedly',
    };
    let next: 'hold' | Error | null = null;
    const held: Array<(error?: Error) => void> = [];
    mocks.getProjectTask.mockImplementation((_projectId: string, taskId: string) => {
      if (taskId !== 'task-1') {
        return Promise.resolve({
          id: taskId,
          status: 'queued',
          executionStep: null,
          errorMessage: null,
        });
      }
      const mode = next;
      next = null;
      if (mode === 'hold') {
        return new Promise((resolve, reject) => {
          held.push((error) => (error ? reject(error) : resolve(original)));
        });
      }
      if (mode instanceof Error) return Promise.reject(mode);
      return Promise.resolve(original);
    });
    return {
      holdNextRead: () => {
        next = 'hold';
      },
      failNextRead: (error: Error) => {
        next = error;
      },
      /** Settle the `index`-th held read (call order): resolve it, or reject it with `error`. */
      releaseHeldRead: ({ index = 0, error }: { index?: number; error?: Error } = {}) =>
        held[index]?.(error),
    };
  }

  /** Open the task-backed session and wait until the provisioning tracker has read its task. */
  async function openSessionWithTask() {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [SESSION_WITH_TASK],
      total: 1,
    });
    mocks.listCredentials.mockResolvedValue([
      { id: 'cred-1', provider: 'hetzner', name: 'My Hetzner', createdAt: Date.now() },
    ]);
    renderProjectChat(`/projects/${PROJECT_ID}/chat/${SESSION_WITH_TASK.id}`);
    await waitFor(() => {
      expect(mocks.getProjectTask).toHaveBeenCalledWith(PROJECT_ID, 'task-1');
    });
  }

  it('retries with only the original prompt, holding Send until that prompt has loaded', async () => {
    const reads = mockTaskReads();
    mocks.submitTask.mockResolvedValue({
      taskId: 'task-retry',
      sessionId: 'session-retry',
      branchName: 'sam/retry',
      status: 'queued',
    });
    await openSessionWithTask();

    reads.holdNextRead();
    fireEvent.click(screen.getByLabelText('Retry task'));

    await waitFor(() => {
      expect(screen.getByText('What do you want to build?')).toBeInTheDocument();
    });
    expect(screen.getByText('Retrying: Fix the login bug')).toBeInTheDocument();
    expect(screen.getByText('Error: Agent crashed unexpectedly')).toBeInTheDocument();
    expect(getProfileControl()).toHaveTextContent('Default Profile');
    // Midpoint: the original prompt is still in flight, so Send must stay held.
    expect(screen.getByText('Loading original prompt...')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sending...' })).toBeDisabled();

    await act(async () => {
      reads.releaseHeldRead();
    });

    const textarea = screen.getByPlaceholderText('Describe what you want the agent to do...');
    await waitFor(() => {
      expect(textarea).toHaveValue('Original task description');
      expect(screen.queryByText('Loading original prompt...')).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(mocks.submitTask).toHaveBeenCalledTimes(1);
    });
    const [, payload] = mocks.submitTask.mock.calls[0] as [string, Record<string, unknown>];
    expect(payload).toMatchObject({
      message: 'Original task description',
      parentTaskId: 'task-1',
    });
    expect(payload).not.toHaveProperty('contextSummary');
  });

  it('releases Send and says why when the original prompt cannot be loaded', async () => {
    const reads = mockTaskReads();
    await openSessionWithTask();

    reads.failNextRead(new Error('Task not found'));
    fireEvent.click(screen.getByLabelText('Retry task'));

    expect(
      await screen.findByText(
        'Could not load the original prompt (Task not found). Type it below to retry.'
      )
    ).toHaveAttribute('role', 'alert');
    expect(screen.queryByText('Loading original prompt...')).not.toBeInTheDocument();
    expect(screen.getByText('Retrying: Fix the login bug')).toBeInTheDocument();

    const textarea = screen.getByPlaceholderText('Describe what you want the agent to do...');
    fireEvent.change(textarea, { target: { value: 'Try the smaller fix first' } });
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('keeps what the user typed when a dismissed retry finishes loading its prompt', async () => {
    const reads = mockTaskReads();
    await openSessionWithTask();

    reads.holdNextRead();
    fireEvent.click(screen.getByLabelText('Retry task'));
    expect(await screen.findByText('Loading original prompt...')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Cancel fork/retry'));
    expect(screen.queryByText('Retrying: Fix the login bug')).not.toBeInTheDocument();
    const textarea = screen.getByPlaceholderText('Describe what you want the agent to do...');
    fireEvent.change(textarea, { target: { value: 'A different idea' } });

    // The stale read now resolves with the original prompt; it must not replace the draft.
    await act(async () => {
      reads.releaseHeldRead();
    });

    expect(textarea).toHaveValue('A different idea');
    expect(screen.queryByText(/Could not load the original prompt/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('drops a load failure for a retry the user has already dismissed', async () => {
    const reads = mockTaskReads();
    await openSessionWithTask();

    reads.holdNextRead();
    fireEvent.click(screen.getByLabelText('Retry task'));
    expect(await screen.findByText('Loading original prompt...')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Cancel fork/retry'));
    const textarea = screen.getByPlaceholderText('Describe what you want the agent to do...');
    fireEvent.change(textarea, { target: { value: 'A different idea' } });

    await act(async () => {
      reads.releaseHeldRead({ error: new Error('Task not found') });
    });

    expect(screen.queryByText(/Could not load the original prompt/)).not.toBeInTheDocument();
    expect(textarea).toHaveValue('A different idea');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('keeps a newer retry of the same session loading until its own prompt arrives', async () => {
    const reads = mockTaskReads();
    await openSessionWithTask();

    reads.holdNextRead();
    fireEvent.click(screen.getByLabelText('Retry task'));
    expect(await screen.findByText('Loading original prompt...')).toBeInTheDocument();

    // Back to the same session and retry it again while the first load is still out.
    const readsBeforeReopen = mocks.getProjectTask.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: /^History/ }));
    fireEvent.click(screen.getByText('Fix the login bug'));
    // Reopening reads the session's task again (provisioning tracker); let that settle first.
    await waitFor(() => {
      expect(mocks.getProjectTask.mock.calls.length).toBeGreaterThan(readsBeforeReopen);
    });
    reads.holdNextRead();
    fireEvent.click(screen.getByLabelText('Retry task'));
    expect(await screen.findByText('Loading original prompt...')).toBeInTheDocument();

    await act(async () => {
      reads.releaseHeldRead({ index: 0 });
    });
    const textarea = screen.getByPlaceholderText('Describe what you want the agent to do...');
    expect(screen.getByText('Loading original prompt...')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sending...' })).toBeDisabled();
    expect(textarea).toHaveValue('');

    await act(async () => {
      reads.releaseHeldRead({ index: 1 });
    });
    await waitFor(() => {
      expect(textarea).toHaveValue('Original task description');
      expect(screen.queryByText('Loading original prompt...')).not.toBeInTheDocument();
    });
  });

  it('clears pending derived state when New Chat is clicked', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [SESSION_WITH_TASK],
      total: 1,
    });
    mocks.listCredentials.mockResolvedValue([
      { id: 'cred-1', provider: 'hetzner', name: 'My Hetzner', createdAt: Date.now() },
    ]);

    renderProjectChat(`/projects/${PROJECT_ID}/chat/${SESSION_WITH_TASK.id}`);

    await waitFor(() => {
      expect(screen.getByTestId('message-view')).toHaveTextContent(SESSION_WITH_TASK.id);
    });

    // Click fork to set pending derived state
    fireEvent.click(screen.getByLabelText('Fork session'));

    await waitFor(() => {
      expect(screen.getByText('Forking from: Fix the login bug')).toBeInTheDocument();
    });

    // Click New Chat — should clear the banner
    fireEvent.click(screen.getByRole('button', { name: 'New Chat', exact: true }));

    await waitFor(() => {
      expect(screen.getByText('What do you want to build?')).toBeInTheDocument();
    });
    expect(screen.queryByText('Forking from: Fix the login bug')).not.toBeInTheDocument();
  });
});

describe('ProvisioningIndicator', () => {
  it('shows staged provisioning progress and time estimate', () => {
    render(
      <ProvisioningIndicator
        bootLogCount={2}
        onViewLogs={vi.fn()}
        state={{
          taskId: 'task-1',
          sessionId: 'session-1',
          branchName: 'sam/test',
          status: 'queued',
          executionStep: 'workspace_ready',
          errorMessage: null,
          startedAt: Date.now(),
          workspaceId: 'workspace-1',
          workspaceUrl: null,
        }}
      />,
      { wrapper: QueryTestWrapper }
    );

    expect(screen.getByText('Installing dependencies · 3 of 4')).toBeInTheDocument();
    expect(screen.getByText(/This usually takes 2–4 minutes/)).toBeInTheDocument();
    expect(screen.getByText('Provisioning VM')).toBeInTheDocument();
    expect(screen.getByText('Starting agent')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View logs' })).toBeInTheDocument();
  });
});

describe('ProjectChat voice input', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getInstantRuntimeEnabled.mockResolvedValue(true);
    mocks.listCredentials.mockResolvedValue([]);
    mocks.getTrialStatus.mockResolvedValue({ available: false });
    mocks.getProviderCatalog.mockResolvedValue({ catalogs: [] });
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    mocks.listAgentProfiles.mockResolvedValue([makeAgentProfile()]);
    mocks.listSkills.mockResolvedValue([]);
    mocks.listProjectTasks.mockResolvedValue({ tasks: [], nextCursor: null });
  });

  it('renders voice button in the new chat input', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });

    renderProjectChat();

    await waitFor(() => {
      expect(screen.getByTestId('voice-button')).toBeInTheDocument();
    });
  });

  it('appends transcribed text to empty input on voice button click', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });

    renderProjectChat();

    await waitFor(() => {
      expect(screen.getByTestId('voice-button')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('voice-button'));

    const textarea = screen.getByPlaceholderText('Describe what you want the agent to do...');
    expect(textarea).toHaveValue('hello world');
  });

  it('appends transcribed text to existing input with space separator', async () => {
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });

    renderProjectChat();

    await waitFor(() => {
      expect(screen.getByTestId('voice-button')).toBeInTheDocument();
    });

    const textarea = screen.getByPlaceholderText('Describe what you want the agent to do...');
    fireEvent.change(textarea, { target: { value: 'existing text' } });

    fireEvent.click(screen.getByTestId('voice-button'));

    expect(textarea).toHaveValue('existing text hello world');
  });
});

describe('ProjectChat profile setup wizard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getInstantRuntimeEnabled.mockResolvedValue(true);
    mocks.listCredentials.mockResolvedValue([
      { id: 'cred-1', provider: 'hetzner', name: 'My Hetzner', createdAt: Date.now() },
    ]);
    mocks.getTrialStatus.mockResolvedValue({ available: false });
    mocks.getProviderCatalog.mockResolvedValue({ catalogs: [] });
    mocks.listAgentProfiles.mockResolvedValue([]);
    mocks.listSkills.mockResolvedValue([]);
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });
    mocks.listProjectTasks.mockResolvedValue({ tasks: [], nextCursor: null });
    mocks.submitTask.mockResolvedValue({
      taskId: 'task-new',
      sessionId: 'session-new',
      branchName: 'sam/task-new',
      status: 'queued',
    });
    mocks.getProjectTask.mockResolvedValue({
      id: 'task-new',
      status: 'queued',
      executionStep: null,
      errorMessage: null,
    });
  });

  it('gates a single agent behind a one-click choice instead of auto-creating a profile', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);

    renderProjectChat();

    await waitFor(() => expect(screen.getByText('Ready to chat')).toBeInTheDocument());
    expect(
      screen.getByPlaceholderText('Choose Start chatting above to write your first message...')
    ).toBeDisabled();
    // The copy names the runtime the click will use, once the installation has answered.
    expect(
      await screen.findByText(
        'One click creates a profile named "Claude Code Chat" that runs in an Instant container. You can change it later.'
      )
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Start chatting with Claude Code/ })
    ).toBeInTheDocument();
    expect(screen.queryByText(/Using/)).not.toBeInTheDocument();
    // Nothing is created until the person clicks (fresh installs never get seeded profiles).
    // Liveness: every read the page makes has answered, so an auto-create would have run.
    await waitFor(() => {
      expect(mocks.getInstantRuntimeEnabled).toHaveBeenCalled();
      expect(mocks.listAgentProfiles).toHaveBeenCalled();
    });
    expect(mocks.createAgentProfile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^Customize/ }));

    await waitFor(() => {
      expect(screen.getByText('What kind of work?')).toBeInTheDocument();
    });
    expect(screen.queryByText('Which agent?')).not.toBeInTheDocument();
    expect(mocks.createAgentProfile).not.toHaveBeenCalled();
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });

  it('creates a single-agent profile through the shortened wizard and submits on the next send', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);

    renderProjectChat();

    await openProfileWizardFromGate();
    expect(screen.getByText('What kind of work?')).toBeInTheDocument();
    expect(screen.queryByText('Which agent?')).not.toBeInTheDocument();

    chooseWorkType(/Build and open PRs/i);
    chooseRuntime(/Cloud VM/i);
    chooseResources();

    await createProfileFromWizard({
      defaultName: 'Claude Code Tasks',
      profileName: 'Claude Builder',
      expectedPayload: {
        agentType: 'claude-code',
        runtime: 'vm',
        resourceRequirementsJson: '{"minVcpu":1,"minMemoryGb":2}',
        workspaceProfile: 'full',
        taskMode: 'task',
      },
    });

    const textarea = await screen.findByPlaceholderText(
      'Describe what you want the agent to do...'
    );
    fireEvent.change(textarea, { target: { value: 'Build a profile-first chat' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(mocks.submitTask).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({
          message: 'Build a profile-first chat',
          agentProfileId: 'created-profile',
        })
      );
    });
  });

  it('keeps invalid resource requirements visible until corrected before creating a profile', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    renderProjectChat();
    await openProfileWizardFromGate();
    chooseWorkType(/Build and open PRs/i);
    chooseRuntime(/Cloud VM/i);

    const cpu = screen.getByRole('spinbutton', { name: /^vCPU/i });
    fireEvent.change(cpu, { target: { value: '0' } });
    expect(cpu).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: /Next/i })).toBeDisabled();
    expect(mocks.createAgentProfile).not.toHaveBeenCalled();

    fireEvent.change(cpu, { target: { value: '0.5' } });
    expect(cpu).toHaveAttribute('aria-invalid', 'false');
    fireEvent.click(screen.getByRole('button', { name: /Next/i }));
    await createProfileFromWizard({
      defaultName: 'Claude Code Tasks',
      profileName: 'Validated resources',
      expectedPayload: { runtime: 'vm', resourceRequirementsJson: '{"minVcpu":0.5}' },
    });
  });

  it('creates an instant chat profile through the explicit runtime step', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);

    renderProjectChat();

    await openProfileWizardFromGate();
    expect(screen.getByText('What kind of work?')).toBeInTheDocument();

    chooseWorkType(/Chat and explore/i);

    expect(screen.getByText('Where should it run?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Instant container/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Cloud VM/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Next/i })).toBeDisabled();

    chooseRuntime(/Instant container/i);

    await createProfileFromWizard({
      defaultName: 'Claude Code Chat',
      profileName: 'Fast Chat',
      expectedPayload: {
        agentType: 'claude-code',
        runtime: 'cf-container',
        resourceRequirementsJson: null,
        workspaceProfile: 'lightweight',
        taskMode: 'conversation',
      },
    });

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Fast Chat'));
  });

  it('waits for the initial profile list before offering quick start', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    let resolveProfiles!: (profiles: ReturnType<typeof makeAgentProfile>[]) => void;
    mocks.listAgentProfiles.mockReturnValue(
      new Promise((resolve) => {
        resolveProfiles = resolve;
      })
    );
    renderProjectChat();

    await waitFor(() => expect(mocks.listAgents).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('button', { name: /Start chatting with/ })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('Describe what you want the agent to do...')).toBeDisabled();
    expect(mocks.createAgentProfile).not.toHaveBeenCalled();

    await act(async () => {
      resolveProfiles([makeAgentProfile({ name: 'Existing Chat' })]);
    });
    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Existing Chat'));
    expect(screen.queryByRole('button', { name: /Start chatting with/ })).not.toBeInTheDocument();
    expect(
      screen.getByPlaceholderText('Describe what you want the agent to do...')
    ).not.toBeDisabled();
    expect(mocks.createAgentProfile).not.toHaveBeenCalled();
  });

  it('one click creates exactly one Instant chat profile and unlocks the composer', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    mocks.getInstantRuntimeEnabled.mockResolvedValue(true);
    renderProjectChat();

    const quickStart = await screen.findByRole('button', {
      name: /Start chatting with Claude Code/,
    });
    // The server has the profile once the create succeeds, so its list returns it.
    mocks.listAgentProfiles.mockResolvedValue([
      makeAgentProfile({
        id: 'created-profile',
        name: 'Claude Code Chat',
        runtime: 'cf-container',
        workspaceProfile: 'lightweight',
        taskMode: 'conversation',
      }),
    ]);
    fireEvent.click(quickStart);

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Claude Code Chat'));
    expect(mocks.createAgentProfile).toHaveBeenCalledTimes(1);
    expect(mocks.createAgentProfile).toHaveBeenCalledWith(
      PROJECT_ID,
      expect.objectContaining({
        name: 'Claude Code Chat',
        agentType: 'claude-code',
        runtime: 'cf-container',
        workspaceProfile: 'lightweight',
        taskMode: 'conversation',
      })
    );
    expect(screen.queryByText('Ready to chat')).not.toBeInTheDocument();
    expect(screen.queryByText('What kind of work?')).not.toBeInTheDocument();
    const composer = await screen.findByPlaceholderText(
      'Describe what you want the agent to do...'
    );
    expect(composer).not.toBeDisabled();
    // The gate's button unmounted under the focus; the box has it now.
    await waitFor(() => expect(composer).toHaveFocus());
  });

  function openSavedProjectChat() {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    const saved = { id: PROJECT_ID, name: 'Project', repository: 'owner/repo' };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(projectQueryKeys.savedCopy('user-1', PROJECT_ID), saved);
    let resolve!: (value: object) => void;
    mocks.getProject.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      })
    );
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/projects/${PROJECT_ID}/chat`]}>
          <Routes>
            <Route path="/projects/:id" element={<Project />}>
              <Route path="chat" element={<ProjectChat />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );
    return (requiredOs: 'macos' | 'linux') =>
      resolve({ ...saved, resourceRequirementsJson: JSON.stringify({ requiredOs }) });
  }

  it.each([
    ['macos', 'vm'],
    ['linux', 'cf-container'],
  ] as const)(
    'joins the pending project read before choosing the quick-start runtime for %s',
    async (os, runtime) => {
      const loadDefault = openSavedProjectChat();
      const quickStart = await screen.findByRole('button', {
        name: /Start chatting with Claude Code/,
      });
      await waitFor(() => expect(mocks.getInstantRuntimeEnabled).toHaveBeenCalled());
      fireEvent.click(quickStart);
      await screen.findByRole('button', { name: /Creating profile/ });
      expect(mocks.createAgentProfile).not.toHaveBeenCalled();
      await act(async () => loadDefault(os));
      await waitFor(() =>
        expect(mocks.createAgentProfile).toHaveBeenCalledWith(
          PROJECT_ID,
          expect.objectContaining({ runtime })
        )
      );
      expect(mocks.getProject).toHaveBeenCalledTimes(1);
      expect(mocks.createAgentProfile).toHaveBeenCalledTimes(1);
    }
  );

  it('waits for the project default before offering Instant in the open wizard', async () => {
    const loadDefault = openSavedProjectChat();
    await openProfileWizardFromGate();
    chooseWorkType(/Chat and explore/i);
    const instant = screen.getByRole('button', { name: /Instant container/i });
    expect(instant).toBeDisabled();
    await act(async () => loadDefault('macos'));
    await waitFor(() => expect(instant).toBeEnabled());
    expect(instant).toHaveTextContent(/Use Linux instead of the project’s macOS default/);
  });

  it('respects a project Mac requirement in quick start even when Instant is available', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    mocks.getInstantRuntimeEnabled.mockResolvedValue(true);
    renderProjectChat(undefined, false, '{"requiredOs":"macos"}');

    await screen.findByText(/that runs in your compute pool/);
    fireEvent.click(screen.getByRole('button', { name: /Start chatting with Claude Code/ }));
    await waitFor(() =>
      expect(mocks.createAgentProfile).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({ runtime: 'vm' })
      )
    );
  });

  it('makes an explicit Instant choice override a Mac default, but only on Instant', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    mocks.getInstantRuntimeEnabled.mockResolvedValue(true);
    renderProjectChat(undefined, false, '{"requiredOs":"macos"}');

    await openProfileWizardFromGate();
    chooseWorkType(/Chat and explore/i);
    chooseRuntime(/Use Linux instead of the project’s macOS default/);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    chooseRuntime(/Cloud VM/i);
    expect(screen.getByRole('combobox', { name: 'Required OS' })).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    chooseRuntime(/Instant container/i);
    await createProfileFromWizard({
      defaultName: 'Claude Code Chat',
      profileName: 'Linux chat',
      expectedPayload: {
        runtime: 'cf-container',
        resourceRequirementsJson: '{"requiredOs":"linux"}',
      },
    });
  });

  it('one click creates a Cloud VM chat profile where Instant is unavailable', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    mocks.getInstantRuntimeEnabled.mockResolvedValue(false);
    renderProjectChat();

    fireEvent.click(await screen.findByRole('button', { name: /Start chatting with Claude Code/ }));

    await waitFor(() => expect(mocks.createAgentProfile).toHaveBeenCalledTimes(1));
    expect(mocks.createAgentProfile).toHaveBeenCalledWith(
      PROJECT_ID,
      expect.objectContaining({
        name: 'Claude Code Chat',
        runtime: 'vm',
        workspaceProfile: 'lightweight',
        taskMode: 'conversation',
      })
    );
  });

  it('shows the error and creates nothing more when the one-click create fails', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    mocks.createAgentProfile.mockRejectedValueOnce(new Error('Profile limit reached'));
    renderProjectChat();

    fireEvent.click(await screen.findByRole('button', { name: /Start chatting with Claude Code/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Profile limit reached');
    expect(mocks.createAgentProfile).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Ready to chat')).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText('Choose Start chatting above to write your first message...')
    ).toBeDisabled();
  });

  it('disables the Instant card in the wizard where Instant is unavailable', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    mocks.getInstantRuntimeEnabled.mockResolvedValue(false);
    renderProjectChat();

    await openProfileWizardFromGate();
    chooseWorkType(/Chat and explore/i);

    const instant = screen.getByRole('button', { name: /Instant container/i });
    await waitFor(() => expect(instant).toBeDisabled());
    expect(instant).toHaveAccessibleDescription(
      'Instant is not available on this installation: it needs Cloudflare Containers.'
    );
    expect(screen.getByRole('button', { name: /Cloud VM/i })).not.toBeDisabled();
  });

  it.each([false, true])(
    'updates the open wizard when Instant availability resolves to %s',
    async (enabled) => {
      mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
      let answer!: (enabled: boolean) => void;
      mocks.getInstantRuntimeEnabled.mockReturnValue(
        new Promise<boolean>((resolve) => {
          answer = resolve;
        })
      );
      renderProjectChat();

      await openProfileWizardFromGate();
      chooseWorkType(/Chat and explore/i);
      const instant = screen.getByRole('button', { name: /Instant container/i });
      expect(instant).toBeDisabled();
      expect(instant).toHaveAccessibleDescription('Checking whether this project can run Instant…');

      await act(async () => answer(enabled));
      if (enabled) {
        await waitFor(() => expect(instant).not.toBeDisabled());
        expect(instant).not.toHaveAttribute('aria-describedby');
      } else {
        await waitFor(() =>
          expect(instant).toHaveAccessibleDescription(
            'Instant is not available on this installation: it needs Cloudflare Containers.'
          )
        );
        expect(instant).toBeDisabled();
      }
    }
  );

  it('a click before the installation answers waits for it and then picks the runtime', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    let answer: (enabled: boolean) => void = () => {};
    mocks.getInstantRuntimeEnabled.mockReturnValue(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      })
    );
    renderProjectChat();

    // Runtime unknown: the copy does not guess it.
    expect(
      await screen.findByText(
        'One click creates a profile named "Claude Code Chat". You can change it later.'
      )
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Start chatting with Claude Code/ }));
    expect(await screen.findByRole('button', { name: /Creating profile/ })).toBeDisabled();
    expect(mocks.createAgentProfile).not.toHaveBeenCalled();

    await act(async () => answer(false));
    await waitFor(() => expect(mocks.createAgentProfile).toHaveBeenCalledTimes(1));
    expect(mocks.createAgentProfile).toHaveBeenCalledWith(
      PROJECT_ID,
      expect.objectContaining({ runtime: 'vm' })
    );
  });

  it.each([false, true])(
    'refreshes cached Instant availability at click time (%s)',
    async (enabled) => {
      mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
      mocks.getInstantRuntimeEnabled.mockResolvedValue(true);
      renderProjectChat();

      await screen.findByText(/that runs in an Instant container/);
      expect(mocks.getInstantRuntimeEnabled).toHaveBeenCalledTimes(1);
      expect(mocks.createAgentProfile).not.toHaveBeenCalled();
      mocks.getInstantRuntimeEnabled.mockResolvedValue(enabled);
      mocks.listAgentProfiles.mockResolvedValue([
        makeAgentProfile({
          id: 'created-profile',
          name: 'Claude Code Chat',
          runtime: enabled ? 'cf-container' : 'vm',
        }),
      ]);

      fireEvent.click(screen.getByRole('button', { name: /Start chatting with Claude Code/ }));

      await waitFor(() => expect(mocks.createAgentProfile).toHaveBeenCalledTimes(1));
      expect(mocks.getInstantRuntimeEnabled).toHaveBeenCalledTimes(2);
      expect(mocks.createAgentProfile).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({
          name: 'Claude Code Chat',
          runtime: enabled ? 'cf-container' : 'vm',
          taskMode: 'conversation',
        })
      );
      expect(
        await screen.findByPlaceholderText('Describe what you want the agent to do...')
      ).not.toBeDisabled();
    }
  );

  it('a double click creates one profile', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    renderProjectChat();
    const quickStart = await screen.findByRole('button', {
      name: /Start chatting with Claude Code/,
    });
    await screen.findByText(/that runs in an Instant container/);

    fireEvent.click(quickStart);
    fireEvent.click(quickStart);

    await waitFor(() => expect(mocks.createAgentProfile).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.createAgentProfile).toHaveBeenCalledTimes(1);
  });

  it('gates multiple agents behind the setup wizard and creates a profile', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_MULTI);

    renderProjectChat();

    await expectCreateProfileGate();
    // Two agents is a real choice, so there is no one-click profile.
    expect(screen.queryByRole('button', { name: /Start chatting with/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Create profile/i }));
    chooseAgent(/OpenAI Codex/i);
    chooseWorkType(/Build and open PRs/i);
    chooseRuntime(/Cloud VM/i);
    chooseResources('2', '4');

    await createProfileFromWizard({
      defaultName: 'OpenAI Codex Tasks',
      profileName: 'Codex Builder',
      expectedPayload: {
        agentType: 'openai-codex',
        runtime: 'vm',
        resourceRequirementsJson: '{"minVcpu":2,"minMemoryGb":4}',
        workspaceProfile: 'full',
        taskMode: 'task',
      },
    });
  });

  it('allows inherited workload resources without a personal cloud key', async () => {
    mocks.listCredentials.mockResolvedValue([]);
    mocks.getTrialStatus.mockResolvedValue({
      available: true,
      hasInfraCredential: true,
      hasAgentCredential: true,
    });
    mocks.getProviderCatalog.mockResolvedValue({ catalogs: [TEST_PROVIDER_CATALOG] });
    mocks.listAgents.mockResolvedValue(AGENTS_MULTI);

    renderProjectChat();

    await openWizardVmStep();

    expect(screen.getByRole('spinbutton', { name: /^vCPU/i })).toHaveValue(null);
    fireEvent.click(screen.getByRole('button', { name: /Next/i }));
    await createProfileFromWizard({
      defaultName: 'Claude Code Chat',
      profileName: 'Inherited resources',
      expectedPayload: { runtime: 'vm', resourceRequirementsJson: null },
    });
  });

  it('clears an explicit workload back to inherited resources with BYOC credentials', async () => {
    mocks.getProviderCatalog.mockResolvedValue({ catalogs: [TEST_PROVIDER_CATALOG] });
    mocks.listAgents.mockResolvedValue(AGENTS_MULTI);

    renderProjectChat();

    await openWizardVmStep();

    const cpu = screen.getByRole('spinbutton', { name: /^vCPU/i });
    fireEvent.change(cpu, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: /Inherit project default/i }));
    expect(cpu).toHaveValue(null);
    fireEvent.click(screen.getByRole('button', { name: /Next/i }));
    await createProfileFromWizard({
      defaultName: 'Claude Code Chat',
      profileName: 'Reset resources',
      expectedPayload: { runtime: 'vm', resourceRequirementsJson: null },
    });
  });

  it('directs users to settings when no agents are configured', async () => {
    mocks.listAgents.mockResolvedValue({ agents: [] });

    renderProjectChat();

    await waitFor(() =>
      expect(screen.getByText('Add an agent to start chatting')).toBeInTheDocument()
    );
    expect(
      screen.getByPlaceholderText('Add an agent in Settings to start chatting...')
    ).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /Settings > Agents/i }));
    expect(screen.getByTestId('settings-page')).toBeInTheDocument();
  });

  it('shows inline validation for duplicate profile names', async () => {
    mocks.listAgents.mockResolvedValue(AGENTS_MULTI);
    mocks.listAgentProfiles.mockResolvedValue([
      makeAgentProfile({
        id: 'prof-existing',
        name: 'Codex Builder',
        agentType: 'openai-codex',
      }),
    ]);

    renderProjectChat();

    const sheet = await openProfilePicker();
    fireEvent.click(within(sheet).getByRole('button', { name: /^New$/ }));
    chooseAgent(/OpenAI Codex/i);
    chooseWorkType(/Build and open PRs/i);
    chooseRuntime(/Cloud VM/i);
    chooseResources();
    fireEvent.change(screen.getByLabelText('Profile name'), { target: { value: 'Codex Builder' } });
    const createButtons = screen.getAllByRole('button', { name: /Create profile/i });
    fireEvent.click(createButtons[createButtons.length - 1]);

    expect(await screen.findByText('Profile "Codex Builder" already exists')).toBeInTheDocument();
    expect(mocks.createAgentProfile).not.toHaveBeenCalled();
  });
});

describe('ProjectChat close conversation button', () => {
  const IDLE_SESSION_WITH_TASK = {
    id: 'session-idle',
    workspaceId: 'ws-idle',
    topic: 'Idle conversation',
    status: 'active' as const,
    isIdle: true,
    taskId: 'task-conv-1',
    messageCount: 5,
    startedAt: Date.now() - 60000,
    endedAt: null,
    createdAt: Date.now() - 60000,
  };
  const IDLE_SESSION_WITHOUT_TASK = {
    id: 'session-instant-idle',
    workspaceId: 'ws-instant-idle',
    topic: 'Idle instant conversation',
    status: 'active' as const,
    isIdle: true,
    taskId: null,
    messageCount: 2,
    startedAt: Date.now() - 60000,
    endedAt: null,
    createdAt: Date.now() - 60000,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getInstantRuntimeEnabled.mockResolvedValue(true);
    mocks.listCredentials.mockResolvedValue([]);
    mocks.getTrialStatus.mockResolvedValue({ available: false });
    mocks.getProviderCatalog.mockResolvedValue({ catalogs: [] });
    mocks.listAgents.mockResolvedValue({
      agents: [{ agentType: 'claude-code', label: 'Claude Code' }],
    });
    mocks.listAgentProfiles.mockResolvedValue([]);
    mocks.availableCommands = [];
    mocks.sleepChatSession.mockResolvedValue({
      status: 'sleeping',
      workspaceId: 'ws-idle',
      chatSessionId: 'session-idle',
      snapshotExpiresAt: '2026-08-28T00:00:00.000Z',
    });
    mocks.closeConversationTask.mockResolvedValue({});
    mocks.stopChatSession.mockResolvedValue({ status: 'stopped', workspaceDeleted: true });
    mocks.listProjectTasks.mockResolvedValue({ tasks: [], nextCursor: null });
  });

  it('passes onSleepConversation to ProjectMessageView and sleeps the linked workspace', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [IDLE_SESSION_WITH_TASK],
      total: 1,
    });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/${IDLE_SESSION_WITH_TASK.id}`);

    await waitFor(() => {
      expect(screen.getByTestId('message-view')).toBeInTheDocument();
    });

    expect(capturedMessageViewProps.current).toHaveProperty('onSleepConversation');
    expect(typeof capturedMessageViewProps.current?.onSleepConversation).toBe('function');

    await act(async () => {
      (capturedMessageViewProps.current?.onSleepConversation as () => void)();
    });

    await waitFor(() => {
      expect(mocks.sleepChatSession).toHaveBeenCalledWith(PROJECT_ID, 'session-idle');
    });
    expect(mocks.closeConversationTask).not.toHaveBeenCalled();
    expect(mocks.stopChatSession).not.toHaveBeenCalled();
  });

  it('passes sleep failures to ProjectMessageView without archiving', async () => {
    mocks.sleepChatSession.mockRejectedValueOnce(new Error('Snapshot is not ready yet'));
    mocks.listChatSessions.mockResolvedValue({
      sessions: [IDLE_SESSION_WITH_TASK],
      total: 1,
    });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/${IDLE_SESSION_WITH_TASK.id}`);

    await waitFor(() => {
      expect(screen.getByTestId('message-view')).toBeInTheDocument();
    });

    await act(async () => {
      (capturedMessageViewProps.current?.onSleepConversation as () => void)();
    });

    await waitFor(() => {
      expect(capturedMessageViewProps.current?.sleepError).toBe('Snapshot is not ready yet');
    });
    expect(mocks.closeConversationTask).not.toHaveBeenCalled();
    expect(mocks.stopChatSession).not.toHaveBeenCalled();
  });

  it('reports a missing workspace instead of sleeping or archiving', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [{ ...IDLE_SESSION_WITH_TASK, workspaceId: null }],
      total: 1,
    });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/${IDLE_SESSION_WITH_TASK.id}`);

    await waitFor(() => {
      expect(screen.getByTestId('message-view')).toBeInTheDocument();
    });

    await act(async () => {
      (capturedMessageViewProps.current?.onSleepConversation as () => void)();
    });

    await waitFor(() => {
      expect(capturedMessageViewProps.current?.sleepError).toBe(
        'This session has no workspace to sleep.'
      );
    });
    expect(mocks.sleepChatSession).not.toHaveBeenCalled();
    expect(mocks.closeConversationTask).not.toHaveBeenCalled();
    expect(mocks.stopChatSession).not.toHaveBeenCalled();
  });

  it('passes onCloseConversation to ProjectMessageView for sleeping-session archive with task', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [{ ...IDLE_SESSION_WITH_TASK, status: 'sleeping' as const }],
      total: 1,
    });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/${IDLE_SESSION_WITH_TASK.id}`);

    await waitFor(() => {
      expect(screen.getByTestId('message-view')).toBeInTheDocument();
    });

    // ProjectMessageView should receive the close-conversation handler
    expect(capturedMessageViewProps.current).toHaveProperty('onCloseConversation');
    expect(typeof capturedMessageViewProps.current?.onCloseConversation).toBe('function');

    // Invoke the handler and verify it calls the API
    await act(async () => {
      (capturedMessageViewProps.current?.onCloseConversation as () => void)();
    });

    await waitFor(() => {
      expect(mocks.closeConversationTask).toHaveBeenCalledWith(PROJECT_ID, 'task-conv-1');
    });
    expect(mocks.sleepChatSession).not.toHaveBeenCalled();
    expect(mocks.stopChatSession).not.toHaveBeenCalled();
  });

  it('stops the chat session for sleeping taskless instant sessions when archived', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [{ ...IDLE_SESSION_WITHOUT_TASK, status: 'sleeping' as const }],
      total: 1,
    });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/${IDLE_SESSION_WITHOUT_TASK.id}`);

    await waitFor(() => {
      expect(screen.getByTestId('message-view')).toBeInTheDocument();
    });

    expect(capturedMessageViewProps.current).toHaveProperty('onCloseConversation');

    await act(async () => {
      (capturedMessageViewProps.current?.onCloseConversation as () => void)();
    });

    await waitFor(() => {
      expect(mocks.stopChatSession).toHaveBeenCalledWith(PROJECT_ID, 'session-instant-idle');
    });
    expect(mocks.sleepChatSession).not.toHaveBeenCalled();
    expect(mocks.closeConversationTask).not.toHaveBeenCalled();
  });

  it('passes loaded agent profiles and slash commands to active session follow-ups', async () => {
    const profile = {
      id: 'profile-1',
      projectId: PROJECT_ID,
      userId: 'user-1',
      name: 'Codex',
      description: 'Review profile',
      agentType: 'openai-codex',
      model: null,
      permissionMode: null,
      systemPromptAppend: null,
      maxTurns: null,
      timeoutMinutes: null,
      vmSizeOverride: null,
      provider: null,
      vmLocation: null,
      workspaceProfile: null,
      devcontainerConfigName: null,
      taskMode: null,
      isBuiltin: false,
      createdAt: '2026-05-18T00:00:00.000Z',
      updatedAt: '2026-05-18T00:00:00.000Z',
    };
    const command = { name: 'review', description: 'Review changes', source: 'cached' as const };
    mocks.listAgentProfiles.mockResolvedValue([profile]);
    mocks.availableCommands = [command];
    mocks.listChatSessions.mockResolvedValue({
      sessions: [IDLE_SESSION_WITH_TASK],
      total: 1,
    });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/${IDLE_SESSION_WITH_TASK.id}`);

    await waitFor(() => {
      expect(screen.getByTestId('message-view')).toBeInTheDocument();
    });

    expect(capturedMessageViewProps.current?.agentProfiles).toEqual([profile]);
    expect(capturedMessageViewProps.current?.slashCommands).toEqual([command]);
  });
});

describe('ProjectChat realtime sidebar updates (capability test)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getInstantRuntimeEnabled.mockResolvedValue(true);
    mocks.listCredentials.mockResolvedValue([]);
    mocks.getTrialStatus.mockResolvedValue({ available: false });
    mocks.getProviderCatalog.mockResolvedValue({ catalogs: [] });
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    mocks.listAgentProfiles.mockResolvedValue([]);
    mocks.listProjectTasks.mockResolvedValue({ tasks: [], nextCursor: null });
  });

  it('applies WebSocket session.created delta to session list (no full refetch)', async () => {
    // Initial load returns one session
    mocks.listChatSessions.mockResolvedValue({
      sessions: [SESSION_1],
      total: 1,
    });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/${SESSION_1.id}`);

    await waitFor(() => {
      expect(screen.getByText('First chat')).toBeInTheDocument();
    });

    const initialCallCount = mocks.listChatSessions.mock.calls.length;

    // Send a session.created delta event via the captured onSessionEvent callback
    const onSessionEvent = mocks.capturedOnSessionEvent;
    expect(onSessionEvent).toBeTruthy();
    await act(async () => {
      onSessionEvent?.({
        type: 'session.created',
        payload: {
          id: 'session-new',
          workspaceId: 'ws-new',
          topic: 'New realtime session',
          status: 'active',
          messageCount: 0,
          createdAt: Date.now(),
        },
      });
    });

    // Wait for the batched state update (~16ms timer)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    // listChatSessions should NOT have been called again — delta was applied directly
    expect(mocks.listChatSessions.mock.calls.length).toBe(initialCallCount);

    // The new session should appear in the sidebar
    await waitFor(() => {
      expect(screen.getByText('New realtime session')).toBeInTheDocument();
    });
  });

  it('forwards realtime attention changes as the mounted permission refresh signal', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [{ ...SESSION_1, attention: null }],
      total: 1,
    });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/${SESSION_1.id}`);
    await waitFor(() => expect(screen.getByTestId('message-view')).toBeInTheDocument());
    expect(capturedMessageViewProps.current?.permissionRefreshSignal).toBeNull();

    const onSessionEvent = mocks.capturedOnSessionEvent;
    expect(onSessionEvent).toBeTruthy();
    await act(async () => {
      onSessionEvent?.({
        type: 'attention.created',
        payload: {
          sessionId: SESSION_1.id,
          markerId: 'permission-marker-1',
          kind: 'needs_input',
          createdAt: 1_234,
          expiresAt: 5_678,
          reason: 'ACP permission required',
          options: [],
        },
      });
    });
    await waitFor(() =>
      expect(capturedMessageViewProps.current?.permissionRefreshSignal).toBe(
        'permission-marker-1:ACP permission required'
      )
    );

    await act(async () => {
      onSessionEvent?.({
        type: 'attention.resolved',
        payload: { sessionId: SESSION_1.id, markerId: 'permission-marker-1' },
      });
    });
    await waitFor(() =>
      expect(capturedMessageViewProps.current?.permissionRefreshSignal).toBeNull()
    );
  });

  it('does a full refetch on reconnect', async () => {
    mocks.listChatSessions.mockResolvedValue({
      sessions: [SESSION_1],
      total: 1,
    });

    renderProjectChat(`/projects/${PROJECT_ID}/chat/${SESSION_1.id}`);

    await waitFor(() => {
      expect(screen.getByText('First chat')).toBeInTheDocument();
    });

    const initialCallCount = mocks.listChatSessions.mock.calls.length;

    // Simulate reconnect — this should trigger a full refetch
    const onReconnected = mocks.capturedOnReconnected;
    expect(onReconnected).toBeTruthy();
    await act(async () => {
      onReconnected?.();
    });

    // Full refetch should have been called
    expect(mocks.listChatSessions.mock.calls.length).toBeGreaterThan(initialCallCount);
  });
});

// Idea pill tests removed — idea pills were removed in the chat-list redesign
// (they duplicated task titles ~95-100% of the time).

describe('ProjectChat agent profile selection', () => {
  const TEST_PROFILES = [
    makeAgentProfile({
      id: 'prof-1',
      name: 'Fast Implementer',
      model: 'claude-sonnet-4-5-20250929',
    }),
    makeAgentProfile({
      id: 'prof-2',
      name: 'Reviewer',
      agentType: 'openai-codex',
    }),
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getInstantRuntimeEnabled.mockResolvedValue(true);
    mocks.listCredentials.mockResolvedValue([
      { id: 'cred-1', provider: 'hetzner', name: 'My Hetzner', createdAt: Date.now() },
    ]);
    mocks.getTrialStatus.mockResolvedValue({ available: false });
    mocks.getProviderCatalog.mockResolvedValue({ catalogs: [] });
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    mocks.listAgentProfiles.mockResolvedValue(TEST_PROFILES);
    mocks.listSkills.mockResolvedValue([]);
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });
    mocks.listProjectTasks.mockResolvedValue({ tasks: [], nextCursor: null });
    mocks.submitTask.mockResolvedValue({
      taskId: 'task-prof',
      sessionId: 'session-prof',
      branchName: 'sam/task-prof',
      status: 'queued',
    });
    mocks.getProjectTask.mockResolvedValue({
      id: 'task-prof',
      status: 'queued',
      executionStep: null,
      errorMessage: null,
    });
  });

  it('submits task with the profile picked from the new-chat cards', async () => {
    renderProjectChat();

    const cards = await screen.findByRole('region', { name: 'Choose a profile' });
    fireEvent.click(await within(cards).findByRole('button', { name: /Reviewer/ }));
    expect(getProfileControl()).toHaveTextContent('Reviewer');

    const textarea = screen.getByPlaceholderText('Describe what you want the agent to do...');
    fireEvent.change(textarea, { target: { value: 'Build a feature' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(mocks.submitTask).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({
          message: 'Build a feature',
          agentProfileId: 'prof-2',
        })
      );
    });
  });

  it('submits task with a profile picked in the picker sheet', async () => {
    renderProjectChat();

    const sheet = await openProfilePicker();
    fireEvent.click(within(sheet).getByRole('button', { name: /Reviewer/ }));
    expect(screen.queryByRole('dialog', { name: 'Choose a profile' })).not.toBeInTheDocument();
    expect(getProfileControl()).toHaveTextContent('Reviewer');

    fireEvent.change(screen.getByPlaceholderText('Describe what you want the agent to do...'), {
      target: { value: 'Review the diff' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(mocks.submitTask).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({ agentProfileId: 'prof-2' })
      );
    });
  });

  it('pre-selects the last-used profile, never flashing the alphabetical first while loading', async () => {
    let resolvePicker: (value: unknown) => void = () => undefined;
    mocks.getProfilePickerState.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePicker = resolve;
      })
    );
    renderProjectChat();

    // Midpoint: profiles are loaded but the person's usage is not yet known.
    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Loading profiles'));
    expect(getProfileControl()).not.toHaveTextContent('Fast Implementer');

    await act(async () => {
      resolvePicker({
        usage: [{ profileId: 'prof-2', lastUsedAt: '2026-10-20T09:00:00.000Z', chatCount: 3 }],
        hiddenProfileIds: [],
        usageWindowDays: 30,
      });
    });

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Reviewer'));
    expect(screen.getByText('Recent')).toBeInTheDocument();
  });

  it('falls back to the first visible profile when picker state cannot load', async () => {
    mocks.getProfilePickerState.mockRejectedValueOnce(new Error('picker unavailable'));
    renderProjectChat();

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Fast Implementer'));
    fireEvent.change(screen.getByPlaceholderText('Describe what you want the agent to do...'), {
      target: { value: 'Still works' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(mocks.submitTask).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({ agentProfileId: 'prof-1' })
      );
    });
  });

  it('leaves hidden profiles out of the cards but keeps them in the picker', async () => {
    mocks.listAgentProfiles.mockResolvedValue([
      ...TEST_PROFILES,
      makeAgentProfile({ id: 'prof-3', name: 'Cron Worker', agentType: 'openai-codex' }),
    ]);
    mocks.getProfilePickerState.mockResolvedValueOnce({
      usage: [],
      hiddenProfileIds: ['prof-3'],
      usageWindowDays: 30,
    });
    renderProjectChat();

    const cards = await screen.findByRole('region', { name: 'Choose a profile' });
    await waitFor(() =>
      expect(within(cards).getByRole('button', { name: /Fast Implementer/ })).toBeInTheDocument()
    );
    expect(within(cards).queryByRole('button', { name: /Cron Worker/ })).not.toBeInTheDocument();
    expect(within(cards).getByRole('button', { name: 'All 3 profiles' })).toBeInTheDocument();

    fireEvent.click(within(cards).getByRole('button', { name: 'All 3 profiles' }));
    const sheet = await screen.findByRole('dialog', { name: 'Choose a profile' });
    fireEvent.click(within(sheet).getByRole('button', { name: /Hidden from new chat \(1\)/ }));
    expect(within(sheet).getByRole('button', { name: /Cron Worker/ })).toBeInTheDocument();
  });

  it('hides a profile from the cards through the picker’s edit mode', async () => {
    mocks.listAgentProfiles.mockResolvedValue([
      ...TEST_PROFILES,
      makeAgentProfile({ id: 'prof-3', name: 'Cron Worker', agentType: 'openai-codex' }),
    ]);
    renderProjectChat();

    const cards = await screen.findByRole('region', { name: 'Choose a profile' });
    await waitFor(() =>
      expect(within(cards).getByRole('button', { name: /Cron Worker/ })).toBeInTheDocument()
    );

    const sheet = await openProfilePicker();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Edit list' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Hide Cron Worker from new chat' }));

    await waitFor(() => {
      expect(mocks.updateProfilePicker).toHaveBeenCalledWith(PROJECT_ID, { hide: ['prof-3'] });
    });
    // The page behind the open sheet is inert; close it to look at the cards again.
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Choose a profile' })).not.toBeInTheDocument()
    );
    await waitFor(() =>
      expect(within(cards).queryByRole('button', { name: /Cron Worker/ })).not.toBeInTheDocument()
    );
    expect(within(cards).getByRole('button', { name: /Reviewer/ })).toBeInTheDocument();
  });

  it('keeps the skill reachable through chat options and sends it with the task', async () => {
    mocks.listSkills.mockResolvedValue([
      {
        ...makeAgentProfile({ id: 'skill-1', name: 'do' }),
        agentType: null,
        effort: null,
        resourceRequirementsJson: null,
        defaultProfileId: null,
      },
    ]);
    renderProjectChat();

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Fast Implementer'));
    expect(screen.queryByRole('combobox', { name: 'Skill' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Chat options' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Skill' }), {
      target: { value: 'skill-1' },
    });
    expect(screen.getByRole('button', { name: 'Chat options (1 set)' })).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('Describe what you want the agent to do...'), {
      target: { value: 'Ship it' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(mocks.submitTask).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({ agentProfileId: 'prof-1', skillId: 'skill-1' })
      );
    });
  });

  it('sends per-chat resources set in chat options with the task', async () => {
    renderProjectChat();

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Fast Implementer'));
    expect(screen.queryByLabelText(/^vCPU/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Chat options' }));
    fireEvent.change(await screen.findByLabelText(/^vCPU/), { target: { value: '4' } });
    fireEvent.change(screen.getByLabelText(/^Mem/), { target: { value: '8' } });
    expect(screen.getByRole('button', { name: 'Chat options (1 set)' })).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('Describe what you want the agent to do...'), {
      target: { value: 'Build the report export' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(mocks.submitTask).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({
          agentProfileId: 'prof-1',
          resourceRequirements: expect.objectContaining({ minVcpu: 4, minMemoryGb: 8 }),
        })
      );
    });
  });

  it('sends a per-chat model and effort set in chat options, and New chat starts clean', async () => {
    mocks.listChatSessions.mockResolvedValueOnce({ sessions: [], total: 0 }).mockResolvedValue({
      sessions: [{ ...SESSION_1, id: 'session-prof', topic: 'Try the bigger model' }],
      total: 1,
    });
    renderProjectChat();

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Fast Implementer'));
    expect(screen.queryByRole('combobox', { name: 'Model' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Chat options' }));
    const model = await screen.findByRole('combobox', { name: 'Model' });
    // The profile's model is what a blank field means.
    expect(model).toHaveAttribute('placeholder', expect.stringMatching(/^Default: /));
    fireEvent.change(model, { target: { value: 'claude-opus-5-5' } });
    const effort = screen.getByRole('combobox', { name: 'Effort' });
    // Claude can run every effort level, including max.
    expect(within(effort).getByRole('option', { name: 'Max' })).toBeInTheDocument();
    fireEvent.change(effort, { target: { value: 'max' } });
    expect(screen.getByRole('button', { name: 'Chat options (2 set)' })).toBeInTheDocument();
    expect(getProfileControl()).toHaveTextContent('max effort');

    fireEvent.change(screen.getByPlaceholderText('Describe what you want the agent to do...'), {
      target: { value: 'Try the bigger model' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(mocks.submitTask).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({
          agentProfileId: 'prof-1',
          model: 'claude-opus-5-5',
          effort: 'max',
        })
      );
    });

    // Overrides are for one chat: the next new chat starts from the profile again.
    await waitFor(() =>
      expect(screen.getByTestId('message-view')).toHaveTextContent('session-prof')
    );
    fireEvent.click(screen.getByRole('button', { name: 'New Chat', exact: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Chat options' }));
    expect(await screen.findByRole('combobox', { name: 'Model' })).toHaveValue('');
    expect(screen.getByRole('combobox', { name: 'Effort' })).toHaveValue('');
  });

  it('sends the account chosen beside To with the chat, and New chat starts on the profile’s', async () => {
    const rows = mergeRows(
      accountRows({
        id: 'personal',
        name: 'Personal Pro',
        kind: 'agent',
        target: 'claude-code',
        isDefault: true,
      }),
      accountRows({ id: 'work', name: 'Work Max', kind: 'agent', target: 'claude-code' })
    );
    mocks.getMyCredentialLimits.mockResolvedValue({ credentials: [], generatedAt: 0 });
    mocks.getResolutionStatus.mockResolvedValue({ consumers: [] });
    mocks.listCCCredentials.mockResolvedValue(rows.credentials);
    mocks.listCCConfigurations.mockResolvedValue(rows.configurations);
    mocks.listCCAttachments.mockResolvedValue(rows.attachments);
    mocks.listProfilePins.mockResolvedValue([]);
    mocks.listChatSessions.mockResolvedValueOnce({ sessions: [], total: 0 }).mockResolvedValue({
      sessions: [{ ...SESSION_1, id: 'session-prof', topic: 'Run it on work' }],
      total: 1,
    });
    renderProjectChat();

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Fast Implementer'));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Runs on Personal Pro, change account' })
    );
    const list = screen.getByRole('group', { name: 'Account for this chat' });
    fireEvent.click(within(list).getByRole('button', { name: /^Work Max/ }));
    expect(
      screen.getByRole('button', { name: 'Runs on Work Max, change account' })
    ).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('Describe what you want the agent to do...'), {
      target: { value: 'Run it on work' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(mocks.submitTask).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({ agentProfileId: 'prof-1', agentConfigurationId: 'cfg-work' })
      );
    });

    // The choice is for one chat: the next new chat runs on the profile's account again.
    await waitFor(() =>
      expect(screen.getByTestId('message-view')).toHaveTextContent('session-prof')
    );
    fireEvent.click(screen.getByRole('button', { name: 'New Chat', exact: true }));
    expect(
      await screen.findByRole('button', { name: 'Runs on Personal Pro, change account' })
    ).toBeInTheDocument();
  });

  it('drops a model and effort chosen for another agent when the profile changes', async () => {
    renderProjectChat();

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Fast Implementer'));
    fireEvent.click(screen.getByRole('button', { name: 'Chat options' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Model' }), {
      target: { value: 'claude-opus-5-5' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Effort' }), {
      target: { value: 'max' },
    });
    expect(screen.getByRole('button', { name: 'Chat options (2 set)' })).toBeInTheDocument();

    // Reviewer runs Codex: a Claude model and a Claude-only effort mean nothing there.
    const sheet = await openProfilePicker();
    fireEvent.click(within(sheet).getByRole('button', { name: /Reviewer/ }));
    expect(getProfileControl()).toHaveTextContent('Reviewer');
    expect(screen.getByRole('button', { name: 'Chat options' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue('');
    const effort = screen.getByRole('combobox', { name: 'Effort' });
    expect(effort).toHaveValue('');
    expect(within(effort).queryByRole('option', { name: 'Max' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('Describe what you want the agent to do...'), {
      target: { value: 'Review the diff' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(mocks.submitTask).toHaveBeenCalledTimes(1));
    const [, payload] = mocks.submitTask.mock.calls[0] as [string, Record<string, unknown>];
    expect(payload).toMatchObject({ agentProfileId: 'prof-2', message: 'Review the diff' });
    expect(payload).not.toHaveProperty('model');
    expect(payload).not.toHaveProperty('effort');
  });

  it('keeps a per-chat effort across a switch to another profile on the same agent', async () => {
    mocks.listAgentProfiles.mockResolvedValue([
      ...TEST_PROFILES,
      makeAgentProfile({ id: 'prof-3', name: 'Careful Builder', agentType: 'claude-code' }),
    ]);
    renderProjectChat();

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Fast Implementer'));
    fireEvent.click(screen.getByRole('button', { name: 'Chat options' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Effort' }), {
      target: { value: 'max' },
    });
    expect(screen.getByRole('button', { name: 'Chat options (1 set)' })).toBeInTheDocument();

    const sheet = await openProfilePicker();
    fireEvent.click(within(sheet).getByRole('button', { name: /Careful Builder/ }));
    expect(getProfileControl()).toHaveTextContent('Careful Builder');
    expect(screen.getByRole('button', { name: 'Chat options (1 set)' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Effort' })).toHaveValue('max');

    fireEvent.change(screen.getByPlaceholderText('Describe what you want the agent to do...'), {
      target: { value: 'Carefully' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(mocks.submitTask).toHaveBeenCalledTimes(1));
    const [, payload] = mocks.submitTask.mock.calls[0] as [string, Record<string, unknown>];
    expect(payload).toMatchObject({ agentProfileId: 'prof-3', effort: 'max' });
    expect(payload).not.toHaveProperty('model');
  });

  it('does not bring back overrides after switching to another agent and back', async () => {
    mocks.listAgentProfiles.mockResolvedValue([
      ...TEST_PROFILES,
      makeAgentProfile({ id: 'prof-3', name: 'Careful Builder', agentType: 'claude-code' }),
    ]);
    renderProjectChat();

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Fast Implementer'));
    fireEvent.click(screen.getByRole('button', { name: 'Chat options' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Effort' }), {
      target: { value: 'max' },
    });
    expect(screen.getByRole('button', { name: 'Chat options (1 set)' })).toBeInTheDocument();

    for (const name of [/Reviewer/, /Careful Builder/]) {
      const sheet = await openProfilePicker();
      fireEvent.click(within(sheet).getByRole('button', { name }));
    }
    // Back on a Claude profile: the Claude-only Max picked earlier does not return.
    expect(getProfileControl()).toHaveTextContent('Careful Builder');
    expect(screen.getByRole('button', { name: 'Chat options' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Effort' })).toHaveValue('');
  });

  it('offers the efforts of the agent a skill switches to', async () => {
    mocks.listSkills.mockResolvedValue([
      {
        ...makeAgentProfile({ id: 'skill-codex', name: 'codex-review' }),
        agentType: 'openai-codex',
        effort: null,
        resourceRequirementsJson: null,
        defaultProfileId: null,
      },
    ]);
    renderProjectChat();

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Fast Implementer'));
    fireEvent.click(screen.getByRole('button', { name: 'Chat options' }));
    const effort = await screen.findByRole('combobox', { name: 'Effort' });
    expect(within(effort).getByRole('option', { name: 'Max' })).toBeInTheDocument();
    fireEvent.change(effort, { target: { value: 'max' } });

    fireEvent.change(screen.getByRole('combobox', { name: 'Skill' }), {
      target: { value: 'skill-codex' },
    });
    const codexEffort = screen.getByRole('combobox', { name: 'Effort' });
    expect(within(codexEffort).queryByRole('option', { name: 'Max' })).not.toBeInTheDocument();
    expect(within(codexEffort).getByRole('option', { name: 'Extra high' })).toBeInTheDocument();
    // Only the skill is counted now: the Claude-only effort no longer applies.
    expect(screen.getByRole('button', { name: 'Chat options (1 set)' })).toBeInTheDocument();
    // To names what will run: the skill's agent, not the profile's.
    expect(getProfileControl()).toHaveTextContent('Codex');
  });

  it('hides every profile not picked lately with the edit list’s suggestion', async () => {
    mocks.listAgentProfiles.mockResolvedValue([
      ...TEST_PROFILES,
      makeAgentProfile({ id: 'prof-3', name: 'Cron Worker', agentType: 'openai-codex' }),
      makeAgentProfile({ id: 'prof-4', name: 'Nightly Audit', agentType: 'openai-codex' }),
    ]);
    mocks.getProfilePickerState.mockResolvedValueOnce({
      usage: [{ profileId: 'prof-1', lastUsedAt: new Date().toISOString(), chatCount: 3 }],
      hiddenProfileIds: [],
      usageWindowDays: 14,
    });
    renderProjectChat();

    const cards = await screen.findByRole('region', { name: 'Choose a profile' });
    await waitFor(() =>
      expect(within(cards).getByRole('button', { name: /Fast Implementer/ })).toBeInTheDocument()
    );

    const sheet = await openProfilePicker();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Edit list' }));
    expect(within(sheet).getByText('3 profiles you haven’t picked in 14 days')).toBeInTheDocument();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Hide 3 from new chat' }));

    await waitFor(() => {
      expect(mocks.updateProfilePicker).toHaveBeenCalledWith(PROJECT_ID, {
        hide: ['prof-2', 'prof-3', 'prof-4'],
      });
    });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Choose a profile' })).not.toBeInTheDocument()
    );
    // One visible profile is left, so the cards give way to the starter prompts; the
    // person's recent profile stays selected.
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Choose a profile' })).not.toBeInTheDocument()
    );
    expect(getProfileControl()).toHaveTextContent('Fast Implementer');
  });

  it('opens the file picker from the toolbar attach button', async () => {
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    renderProjectChat();

    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Fast Implementer'));
    expect(screen.getAllByRole('button', { name: 'Attach files to this task' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Attach files to this task' }));

    expect(click).toHaveBeenCalledTimes(1);
    expect((click.mock.contexts[0] as HTMLInputElement).type).toBe('file');
    click.mockRestore();
  });

  it('starts an instant session for a cf-container profile without cloud credentials', async () => {
    mocks.listCredentials.mockResolvedValue([]);
    mocks.listAgentProfiles.mockResolvedValue([
      makeAgentProfile({
        id: 'prof-instant',
        name: 'Instant Chat',
        runtime: 'cf-container',
        workspaceProfile: 'lightweight',
        taskMode: 'conversation',
      }),
    ]);
    mocks.listChatSessions.mockResolvedValueOnce({ sessions: [], total: 0 }).mockResolvedValue({
      sessions: [
        {
          ...SESSION_1,
          id: 'session-instant',
          workspaceId: 'ws-instant',
          topic: 'Read the repo and summarize it',
        },
      ],
      total: 1,
    });
    mocks.startInstantChatSession.mockResolvedValue({
      status: 'running',
      runtime: { runtime: 'cf-container', reason: 'explicit-cf-container' },
      sessionId: 'session-instant',
      workspaceId: 'ws-instant',
      nodeId: 'node-instant',
      agentSessionId: 'agent-session-instant',
      acpSessionId: 'acp-session-instant',
      workspaceUrl: 'https://ws-instant.example.test',
      timings: {
        setupDurationMs: 100,
        installDurationMs: 20,
        agentReadyDurationMs: 20,
        workspaceCreateDurationMs: 20,
        acpSessionCreateDurationMs: 20,
        acpSessionStartDurationMs: 20,
      },
    });

    renderProjectChat();

    // One profile: no cards to choose from, the To control simply names it.
    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Instant Chat'));
    expect(screen.queryByRole('region', { name: 'Choose a profile' })).not.toBeInTheDocument();

    const textarea = screen.getByPlaceholderText('Describe what you want the agent to do...');
    fireEvent.change(textarea, { target: { value: 'Read the repo and summarize it' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(mocks.startInstantChatSession).toHaveBeenCalledWith(PROJECT_ID, {
        message: 'Read the repo and summarize it',
        agentProfileId: 'prof-instant',
        skillId: undefined,
      });
    });
    expect(mocks.submitTask).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(screen.getByTestId('message-view')).toHaveTextContent('session-instant');
    });
  });

  it('sends a per-chat model and effort with an instant session', async () => {
    mocks.listCredentials.mockResolvedValue([]);
    mocks.listAgentProfiles.mockResolvedValue([
      makeAgentProfile({
        id: 'prof-instant',
        name: 'Instant Chat',
        agentType: 'openai-codex',
        model: 'gpt-6.1-sol',
        effort: 'high',
        runtime: 'cf-container',
        workspaceProfile: 'lightweight',
        taskMode: 'conversation',
      }),
    ]);
    mocks.startInstantChatSession.mockResolvedValue({
      status: 'starting',
      runtime: { runtime: 'cf-container', reason: 'explicit-cf-container' },
      taskId: 'task-instant',
      sessionId: 'session-instant',
      workspaceId: 'ws-instant',
      nodeId: 'node-instant',
      workspaceUrl: 'https://ws-instant.example.test',
    });

    renderProjectChat();
    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Instant Chat'));
    fireEvent.click(screen.getByRole('button', { name: 'Chat options' }));
    const effort = await screen.findByRole('combobox', { name: 'Effort' });
    expect(within(effort).getByRole('option', { name: 'Default: High' })).toBeInTheDocument();
    fireEvent.change(effort, { target: { value: 'low' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), {
      target: { value: 'gpt-6.1-astra' },
    });

    fireEvent.change(screen.getByPlaceholderText('Describe what you want the agent to do...'), {
      target: { value: 'Quick question' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(mocks.startInstantChatSession).toHaveBeenCalledWith(PROJECT_ID, {
        message: 'Quick question',
        agentProfileId: 'prof-instant',
        skillId: undefined,
        model: 'gpt-6.1-astra',
        effort: 'low',
      });
    });
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });

  it('opens the new-profile wizard from the picker sheet', async () => {
    renderProjectChat();

    const sheet = await openProfilePicker();
    fireEvent.click(within(sheet).getByRole('button', { name: /^New$/ }));

    expect(screen.getByText('What kind of work?')).toBeInTheDocument();
    expect(screen.queryByText('Which agent?')).not.toBeInTheDocument();
  });
});

/**
 * Start work (T7) replaced the Execute button, so the chat page no longer has an
 * idea-execution mode: `?executeIdea=` is not read, the composer is not pre-filled with a
 * generated prompt, and no idea is linked after submit. Regression guard for the removal —
 * the old effect and the old post-submit link both lived in `useProjectChatState`.
 */
describe('ProjectChat no longer executes ideas', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getInstantRuntimeEnabled.mockResolvedValue(true);
    mocks.listCredentials.mockResolvedValue([]);
    mocks.getTrialStatus.mockResolvedValue({ available: false });
    mocks.getProviderCatalog.mockResolvedValue({ catalogs: [] });
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    mocks.listAgentProfiles.mockResolvedValue([makeAgentProfile()]);
    mocks.listSkills.mockResolvedValue([]);
    mocks.availableCommands = [];
    mocks.listProjectTasks.mockResolvedValue({ tasks: [], nextCursor: null });
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });
    mocks.listCredentials.mockResolvedValue([
      { id: 'cred-1', provider: 'hetzner', name: 'My Hetzner', createdAt: Date.now() },
    ]);
  });

  it('leaves the composer empty when the URL still carries an executeIdea parameter', async () => {
    renderProjectChat(`/projects/${PROJECT_ID}/chat?executeIdea=idea-1`);

    await waitFor(() => {
      expect(screen.getByText('What do you want to build?')).toBeInTheDocument();
    });

    const composer = screen.getByPlaceholderText('Describe what you want the agent to do...');
    expect(composer).toHaveValue('');
    expect(screen.queryByText(/\/do skill/i)).not.toBeInTheDocument();
  });

  it('submits a typed message without an idea id and links nothing afterwards', async () => {
    mocks.submitTask.mockResolvedValue({
      taskId: 'task-new',
      sessionId: 'session-new',
      branchName: 'sam/thing',
      status: 'queued',
    });

    renderProjectChat(`/projects/${PROJECT_ID}/chat?executeIdea=idea-1`);

    await waitFor(() => {
      expect(screen.getByText('What do you want to build?')).toBeInTheDocument();
    });

    const composer = screen.getByPlaceholderText('Describe what you want the agent to do...');
    fireEvent.change(composer, { target: { value: 'Run the tests.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(mocks.submitTask).toHaveBeenCalledTimes(1));
    const body = mocks.submitTask.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(body.message).toBe('Run the tests.');
    expect(body).not.toHaveProperty('sourceIdeaId');
  });
});

// The composer's "is there compute I may use" gate. Installation machines (an enabled platform
// cloud credential, reported as `hasInfraCredential`) count whether or not the SAM-managed AI proxy
// is on. Self-hosted installs run with the proxy off, so `available` is false there while the
// installation still provides machines: keying the gate on `available` refused every send.
describe('ProjectChat compute gate (installation machines, AI proxy off)', () => {
  const GATE_MESSAGE = /Cloud credentials required/;

  const SUBMITTED = {
    taskId: 'task-gate',
    sessionId: 'session-gate',
    branchName: 'sam/task-gate',
    status: 'queued',
  } as const;
  const QUEUED_ROW = {
    id: 'task-gate',
    status: 'queued',
    executionStep: null,
    errorMessage: null,
  } as const;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getInstantRuntimeEnabled.mockResolvedValue(true);
    // No cloud account of the user's own.
    mocks.listCredentials.mockResolvedValue([]);
    mocks.listAgents.mockResolvedValue(AGENTS_SINGLE);
    mocks.listAgentProfiles.mockResolvedValue([
      makeAgentProfile({ id: 'prof-gate', name: 'Conversation profile' }),
    ]);
    mocks.submitTask.mockResolvedValue(SUBMITTED);
    mocks.getProjectTask.mockResolvedValue(QUEUED_ROW);
    mocks.getProviderCatalog.mockResolvedValue({ catalogs: [] });
    mocks.listProjectTasks.mockResolvedValue({ tasks: [], nextCursor: null });
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });
    mocks.listSkills.mockResolvedValue([]);
  });

  async function typeAndSend(text: string) {
    const textarea = await screen.findByPlaceholderText(
      'Describe what you want the agent to do...'
    );
    fireEvent.change(textarea, { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  }

  it('sends when the installation provides machines and the AI proxy is off', async () => {
    // What GET /api/trial-status returns on a self-hosted box (verified on the live test box).
    mocks.getTrialStatus.mockResolvedValue({
      available: false,
      agentType: null,
      hasInfraCredential: true,
      hasAgentCredential: false,
      dailyTokenBudget: null,
      dailyTokenUsage: null,
    });

    renderProjectChat();

    // The provider catalog is only read once the hook decides compute exists, so this is the
    // real hook reaching "has compute" from the server answer, not a value the test injected.
    await waitFor(() => expect(mocks.getProviderCatalog).toHaveBeenCalled());
    await typeAndSend('Say hello');

    await waitFor(() => {
      expect(mocks.submitTask).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({ message: 'Say hello', agentProfileId: 'prof-gate' })
      );
    });
    expect(screen.queryByText(GATE_MESSAGE)).not.toBeInTheDocument();
  });

  it('does not refuse a send made while the compute reads are still in flight', async () => {
    // Hold GET /api/trial-status open so the send lands before it answers (cold load).
    let releaseTrialStatus: (value: unknown) => void = () => undefined;
    mocks.getTrialStatus.mockReturnValue(
      new Promise((resolve) => {
        releaseTrialStatus = resolve;
      })
    );

    renderProjectChat();

    await waitFor(() => expect(mocks.getTrialStatus).toHaveBeenCalled());
    // Liveness: the composer and its profile rendered before the send.
    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Conversation profile'));
    await typeAndSend('Say hello');

    await waitFor(() => {
      expect(mocks.submitTask).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({ message: 'Say hello' })
      );
    });
    expect(screen.queryByText(GATE_MESSAGE)).not.toBeInTheDocument();

    await act(async () => {
      releaseTrialStatus({
        available: false,
        agentType: null,
        hasInfraCredential: true,
        hasAgentCredential: false,
        dailyTokenBudget: null,
        dailyTokenUsage: null,
      });
    });
  });

  it('sends a macOS request without a cloud account and keeps the draft on placement failure', async () => {
    mocks.getTrialStatus.mockResolvedValue({
      available: false,
      agentType: null,
      hasInfraCredential: false,
      hasAgentCredential: false,
      dailyTokenBudget: null,
      dailyTokenUsage: null,
    });

    const failure = 'No Mac is available in this pool.';
    mocks.submitTask.mockRejectedValueOnce(new Error(failure));
    renderProjectChat();

    // Both cloud reads are negative. Only the server knows whether a Mac is available.
    await waitFor(() => {
      expect(mocks.getTrialStatus).toHaveBeenCalled();
      expect(mocks.listCredentials).toHaveBeenCalled();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(getProfileControl()).toHaveTextContent('Conversation profile');
    fireEvent.click(screen.getByRole('button', { name: 'Chat options' }));
    const os = screen.getByRole('combobox', { name: 'Required OS' });
    fireEvent.change(os, { target: { value: 'macos' } });
    await typeAndSend('Run Xcode');
    expect(await screen.findByText(failure)).toBeInTheDocument();
    expect(screen.getByDisplayValue('Run Xcode')).toBeInTheDocument();
    expect(os).toHaveValue('macos');
    expect(mocks.submitTask).toHaveBeenCalledWith(
      PROJECT_ID,
      expect.objectContaining({ resourceRequirements: { requiredOs: 'macos' } })
    );
    expect(mocks.getProviderCatalog).not.toHaveBeenCalled();
  });

  it('shows inherited macOS on Instant, then sends Any as an explicit override', async () => {
    mocks.startInstantChatSession.mockRejectedValueOnce(new Error('Instant requires Linux.'));
    mocks.listAgentProfiles.mockResolvedValue([
      makeAgentProfile({ id: 'prof-gate', name: 'Instant', runtime: 'cf-container' }),
    ]);
    mocks.listSkills.mockResolvedValue([
      { id: 'apple', name: 'iOS build', resourceRequirementsJson: '{"requiredOs":"macos"}' },
    ]);
    renderProjectChat();
    await waitFor(() => expect(getProfileControl()).toHaveTextContent('Instant'));
    fireEvent.click(screen.getByRole('button', { name: 'Chat options' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Skill' }), {
      target: { value: 'apple' },
    });
    const os = screen.getByRole('combobox', { name: 'Required OS' });
    expect(os).toHaveDisplayValue(/Inherit.*macOS/);
    await typeAndSend('Run build');
    expect(await screen.findByText('Instant requires Linux.')).toBeInTheDocument();
    expect(mocks.startInstantChatSession).toHaveBeenCalledOnce();
    expect(mocks.submitTask).not.toHaveBeenCalled();
    fireEvent.change(os, { target: { value: 'any' } });
    await typeAndSend('Run build');
    await waitFor(() =>
      expect(mocks.submitTask).toHaveBeenCalledWith(
        PROJECT_ID,
        expect.objectContaining({ skillId: 'apple', resourceRequirements: { requiredOs: 'any' } })
      )
    );
  });
});
