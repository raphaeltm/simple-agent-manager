import { fireEvent, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Navigate, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider } from '../../../src/hooks/useToast';
import { renderWithQuery } from '../../test-utils/query-test-utils';

const mocks = vi.hoisted(() => ({
  getProject: vi.fn(),
  listProjectTasks: vi.fn(),
  getProjectTask: vi.fn(),
  listTaskEvents: vi.fn(),
  listGitHubInstallations: vi.fn(),
  listWorkspaces: vi.fn(),
  getProjectRuntimeConfig: vi.fn(),
  upsertProjectRuntimeEnvVar: vi.fn(),
  deleteProjectRuntimeEnvVar: vi.fn(),
  upsertProjectRuntimeFile: vi.fn(),
  deleteProjectRuntimeFile: vi.fn(),
  updateProject: vi.fn(),
  createProjectTask: vi.fn(),
  updateProjectTask: vi.fn(),
  deleteProjectTask: vi.fn(),
  updateProjectTaskStatus: vi.fn(),
  addTaskDependency: vi.fn(),
  removeTaskDependency: vi.fn(),
  delegateTask: vi.fn(),
  deleteProject: vi.fn(),
  listProjects: vi.fn(),
  listActivityEvents: vi.fn(),
  listChatSessions: vi.fn(),
  getProviderCatalog: vi.fn(),
  listCredentials: vi.fn(),
  listAgentProfiles: vi.fn(),
  listProjectRepositories: vi.fn(),
  discoverSubmoduleRepos: vi.fn(),
  listAvailableRepositories: vi.fn(),
  getProjectMembers: vi.fn(),
}));

vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api')>()),
  getProject: mocks.getProject,
  listProjectTasks: mocks.listProjectTasks,
  getProjectTask: mocks.getProjectTask,
  listTaskEvents: mocks.listTaskEvents,
  listGitHubInstallations: mocks.listGitHubInstallations,
  listWorkspaces: mocks.listWorkspaces,
  getProjectRuntimeConfig: mocks.getProjectRuntimeConfig,
  upsertProjectRuntimeEnvVar: mocks.upsertProjectRuntimeEnvVar,
  deleteProjectRuntimeEnvVar: mocks.deleteProjectRuntimeEnvVar,
  upsertProjectRuntimeFile: mocks.upsertProjectRuntimeFile,
  deleteProjectRuntimeFile: mocks.deleteProjectRuntimeFile,
  updateProject: mocks.updateProject,
  createProjectTask: mocks.createProjectTask,
  updateProjectTask: mocks.updateProjectTask,
  deleteProjectTask: mocks.deleteProjectTask,
  updateProjectTaskStatus: mocks.updateProjectTaskStatus,
  addTaskDependency: mocks.addTaskDependency,
  removeTaskDependency: mocks.removeTaskDependency,
  delegateTask: mocks.delegateTask,
  deleteProject: mocks.deleteProject,
  listProjects: mocks.listProjects,
  listActivityEvents: mocks.listActivityEvents,
  listChatSessions: mocks.listChatSessions,
  getProviderCatalog: mocks.getProviderCatalog,
  listCredentials: mocks.listCredentials,
  listAgentProfiles: mocks.listAgentProfiles,
  listProjectRepositories: mocks.listProjectRepositories,
  discoverSubmoduleRepos: mocks.discoverSubmoduleRepos,
  listAvailableRepositories: mocks.listAvailableRepositories,
  getProjectMembers: mocks.getProjectMembers,
}));

vi.mock('../../../src/components/UserMenu', () => ({
  UserMenu: () => <div data-testid="user-menu">user-menu</div>,
}));

vi.mock('../../../src/components/AuthProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/components/AuthProvider')>()),
  useAuth: () => ({ user: { id: 'user-1', email: 'owner@example.com', name: 'Project Owner' } }),
}));

const mockSetProjectName = vi.fn();
vi.mock('../../../src/components/AppShell', () => ({
  useAppShell: () => ({ setProjectName: mockSetProjectName }),
}));

import { useProjectList } from '../../../src/hooks/useProjectData';
import { PROJECT_LIST_LIMIT } from '../../../src/lib/project-query-config';
import { Project } from '../../../src/pages/Project';
import { ProjectActivity } from '../../../src/pages/ProjectActivity';
import {
  ProjectSettings,
  ProjectSettingsAccess,
  ProjectSettingsAccounts,
  ProjectSettingsAgents,
  ProjectSettingsDeploy,
  ProjectSettingsGeneral,
  ProjectSettingsIndexRedirect,
  ProjectSettingsInfrastructure,
  ProjectSettingsRuntime,
} from '../../../src/pages/ProjectSettings';
import { ProjectTasks } from '../../../src/pages/ProjectTasks';

/**
 * Stand-in for the app-shell sidebar: the same hook, query key and limit that
 * `AppShell` passes to `SidebarProjectList`, with polling off so only the delete
 * flow can change what it shows.
 */
function SidebarProjects() {
  const { projects } = useProjectList({
    queryScope: 'user-1',
    limit: PROJECT_LIST_LIMIT,
    pollInterval: 0,
  });
  return (
    <ul aria-label="Sidebar projects">
      {projects.map((project) => (
        <li key={project.id}>{project.name}</li>
      ))}
    </ul>
  );
}

function renderProjectPage(path = '/projects/proj-1/tasks', withSidebar = false) {
  return renderWithQuery(
    <ToastProvider>
      <MemoryRouter initialEntries={[path]}>
        {withSidebar && <SidebarProjects />}
        <Routes>
          <Route path="/" element={<div>Dashboard</div>} />
          <Route path="/projects/:id" element={<Project />}>
            <Route index element={<Navigate to="tasks" replace />} />
            <Route path="tasks" element={<ProjectTasks />} />
            <Route path="settings" element={<ProjectSettings />}>
              <Route index element={<ProjectSettingsIndexRedirect />} />
              <Route path="general" element={<ProjectSettingsGeneral />} />
              <Route path="access" element={<ProjectSettingsAccess />} />
              <Route path="accounts" element={<ProjectSettingsAccounts />} />
              <Route path="agents" element={<ProjectSettingsAgents />} />
              <Route path="infrastructure" element={<ProjectSettingsInfrastructure />} />
              <Route path="runtime" element={<ProjectSettingsRuntime />} />
              <Route path="deploy" element={<ProjectSettingsDeploy />} />
            </Route>
            <Route path="activity" element={<ProjectActivity />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </ToastProvider>
  );
}

describe('Project page', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mocks.getProject.mockResolvedValue({
      id: 'proj-1',
      userId: 'user-1',
      name: 'Project One',
      description: 'Project description',
      installationId: 'inst-1',
      repository: 'acme/repo-one',
      defaultBranch: 'main',
      createdAt: '2026-02-18T00:00:00.000Z',
      updatedAt: '2026-02-18T00:00:00.000Z',
      summary: {
        linkedWorkspaces: 1,
        taskCountsByStatus: { draft: 1 },
      },
    });

    mocks.listProjectTasks.mockResolvedValue({
      tasks: [
        {
          id: 'task-1',
          projectId: 'proj-1',
          userId: 'user-1',
          parentTaskId: null,
          workspaceId: null,
          title: 'Draft task',
          description: 'Task description',
          status: 'draft',
          priority: 3,
          agentProfileHint: null,
          blocked: false,
          startedAt: null,
          completedAt: null,
          errorMessage: null,
          outputSummary: null,
          outputBranch: null,
          outputPrUrl: null,
          createdAt: '2026-02-18T00:00:00.000Z',
          updatedAt: '2026-02-18T00:00:00.000Z',
        },
      ],
      nextCursor: null,
    });

    mocks.listGitHubInstallations.mockResolvedValue([
      {
        id: 'inst-1',
        userId: 'user-1',
        installationId: '123',
        accountType: 'personal',
        accountName: 'octocat',
        createdAt: '2026-02-18T00:00:00.000Z',
        updatedAt: '2026-02-18T00:00:00.000Z',
      },
    ]);
    mocks.listWorkspaces.mockResolvedValue([]);
    // RepositoryAccessSettings (rendered in the settings tab) lazy-loads these.
    mocks.listProjectRepositories.mockResolvedValue({
      primaryRepository: 'acme/repo-one',
      repositories: [],
    });
    mocks.discoverSubmoduleRepos.mockResolvedValue({ suggestions: [] });
    mocks.listAvailableRepositories.mockResolvedValue({ repositories: [] });
    mocks.getProjectMembers.mockResolvedValue({
      members: [
        {
          id: 'member-1',
          projectId: 'proj-1',
          userId: 'user-1',
          role: 'owner',
          status: 'active',
          joinedAt: '2026-02-18T00:00:00.000Z',
          createdAt: '2026-02-18T00:00:00.000Z',
          updatedAt: '2026-02-18T00:00:00.000Z',
          user: {
            id: 'user-1',
            email: 'owner@example.com',
            name: 'Project Owner',
          },
        },
      ],
      inviteLinks: [],
      accessRequests: [],
    });
    mocks.getProjectRuntimeConfig.mockResolvedValue({
      envVars: [],
      files: [],
    });
    mocks.upsertProjectRuntimeEnvVar.mockResolvedValue({
      envVars: [],
      files: [],
    });
    mocks.updateProject.mockResolvedValue({});
    mocks.createProjectTask.mockResolvedValue({});
    mocks.deleteProjectTask.mockResolvedValue({ success: true });
    mocks.updateProjectTaskStatus.mockResolvedValue({});
    mocks.delegateTask.mockResolvedValue({});
    mocks.deleteProject.mockResolvedValue({ success: true });
    mocks.listActivityEvents.mockResolvedValue({ events: [], hasMore: false });
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });
    mocks.getProviderCatalog.mockResolvedValue({ catalogs: [] });
    mocks.listCredentials.mockResolvedValue([]);
    mocks.listAgentProfiles.mockResolvedValue([]);
  });

  it('loads project details and renders task backlog on tasks tab', async () => {
    renderProjectPage('/projects/proj-1/tasks');

    await waitFor(() => {
      expect(mocks.getProject).toHaveBeenCalledWith('proj-1', expect.any(AbortSignal));
      expect(mocks.listProjectTasks).toHaveBeenCalledWith('proj-1', {
        status: undefined,
        minPriority: undefined,
        sort: 'createdAtDesc',
      });
    });

    expect(await screen.findByRole('link', { name: 'Draft task' })).toBeInTheDocument();
  });

  it('syncs task filters to list request', async () => {
    renderProjectPage('/projects/proj-1/tasks');

    const statusSelect = await screen.findByLabelText('Status');
    fireEvent.change(statusSelect, { target: { value: 'ready' } });

    await waitFor(() => {
      expect(mocks.listProjectTasks).toHaveBeenLastCalledWith('proj-1', {
        status: 'ready',
        minPriority: undefined,
        sort: 'createdAtDesc',
      });
    });

    const sortSelect = screen.getByLabelText('Sort');
    fireEvent.change(sortSelect, { target: { value: 'priorityDesc' } });

    await waitFor(() => {
      expect(mocks.listProjectTasks).toHaveBeenLastCalledWith('proj-1', {
        status: 'ready',
        minPriority: undefined,
        sort: 'priorityDesc',
      });
    });
  });

  it('creates a task from the new-task form', async () => {
    renderProjectPage('/projects/proj-1/tasks');

    fireEvent.click(await screen.findByRole('button', { name: 'New task' }));

    fireEvent.change(screen.getByPlaceholderText('Task title'), {
      target: { value: 'Write migration' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));

    await waitFor(() => {
      expect(mocks.createProjectTask).toHaveBeenCalledWith('proj-1', {
        title: 'Write migration',
        description: undefined,
        priority: 0,
        parentTaskId: undefined,
        agentProfileHint: undefined,
      });
    });
  });

  it('supports multi-character typing across new-task form fields', async () => {
    renderProjectPage('/projects/proj-1/tasks');

    fireEvent.click(await screen.findByRole('button', { name: 'New task' }));

    const titleInput = screen.getByPlaceholderText('Task title');
    fireEvent.change(titleInput, { target: { value: 'W' } });
    fireEvent.change(titleInput, { target: { value: 'Wr' } });
    fireEvent.change(titleInput, { target: { value: 'Write docs' } });

    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), {
      target: { value: 'Document edge cases for typing flows' },
    });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Priority' }), {
      target: { value: '11' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Create Task' }));

    await waitFor(() => {
      expect(mocks.createProjectTask).toHaveBeenCalledWith('proj-1', {
        title: 'Write docs',
        description: 'Document edge cases for typing flows',
        priority: 11,
        parentTaskId: undefined,
        agentProfileHint: undefined,
      });
    });
  });

  it('saves runtime env vars from project settings tab', async () => {
    mocks.upsertProjectRuntimeEnvVar.mockResolvedValue({
      envVars: [{ key: 'API_TOKEN', value: null, isSecret: true, hasValue: true }],
      files: [],
    });

    renderProjectPage('/projects/proj-1/settings/runtime');

    fireEvent.change(await screen.findByLabelText('Runtime env key'), {
      target: { value: 'API_TOKEN' },
    });
    fireEvent.change(screen.getByLabelText('Runtime env value'), {
      target: { value: 'secret-value' },
    });
    fireEvent.click(screen.getByLabelText('Secret'));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));

    await waitFor(() => {
      expect(mocks.upsertProjectRuntimeEnvVar).toHaveBeenCalledWith('proj-1', {
        key: 'API_TOKEN',
        value: 'secret-value',
        isSecret: true,
      });
    });
  });

  it('removes a project deleted from settings from the cached sidebar list at once', async () => {
    const summary = (id: string, name: string) => ({
      id,
      name,
      repository: `acme/${id}`,
      defaultBranch: 'main',
      status: 'active',
      createdAt: '2026-02-18T00:00:00.000Z',
      updatedAt: '2026-02-18T00:00:00.000Z',
    });
    mocks.listProjects.mockResolvedValueOnce({
      projects: [summary('proj-1', 'Project One'), summary('proj-2', 'Project Two')],
      nextCursor: null,
    });
    // The server refetch after the delete stays in flight, so the sidebar can only
    // change if the delete itself updated the cached list.
    let resolveRefetch: (value: unknown) => void = () => {};
    mocks.listProjects.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRefetch = resolve;
      })
    );

    renderProjectPage('/projects/proj-1/settings/general', true);
    const sidebar = await screen.findByRole('list', { name: 'Sidebar projects' });
    await waitFor(() => expect(sidebar).toHaveTextContent('Project One'));
    expect(sidebar).toHaveTextContent('Project Two');

    fireEvent.click(await screen.findByRole('button', { name: 'Delete Project' }));
    fireEvent.change(screen.getByLabelText('Confirm project name'), {
      target: { value: 'Project One' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Permanently Delete' }));

    // Navigation does not wait for the list refetch, which is still pending here.
    expect(await screen.findByText('Dashboard')).toBeInTheDocument();
    expect(mocks.deleteProject).toHaveBeenCalledWith('proj-1');
    await waitFor(() => expect(sidebar).not.toHaveTextContent('Project One'));
    // Liveness: the other project is still listed, so the list was filtered, not emptied.
    expect(sidebar).toHaveTextContent('Project Two');
    // And the shared list is refetched from the server rather than trusted forever.
    expect(mocks.listProjects).toHaveBeenCalledTimes(2);

    resolveRefetch({ projects: [summary('proj-2', 'Project Two')], nextCursor: null });
    await waitFor(() => expect(sidebar).toHaveTextContent('Project Two'));
    expect(sidebar).not.toHaveTextContent('Project One');
  });

  it('does not render a desktop header bar (project name is in the sidebar)', async () => {
    renderProjectPage();
    await screen.findByRole('link', { name: 'Draft task' });
    // No PageLayout header — project name is communicated to sidebar via AppShell context
    expect(screen.queryByRole('heading', { name: 'Project One' })).not.toBeInTheDocument();
    expect(mockSetProjectName).toHaveBeenCalledWith('Project One');
  });
});
