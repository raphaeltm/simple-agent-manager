import { fireEvent, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider } from '../../../src/hooks/useToast';
import { renderWithQuery } from '../../test-utils/query-test-utils';

const mocks = vi.hoisted(() => ({
  getProject: vi.fn(),
  listGitHubInstallations: vi.fn(),
  listWorkspaces: vi.fn(),
  getProjectRuntimeConfig: vi.fn(),
  upsertProjectRuntimeEnvVar: vi.fn(),
  deleteProjectRuntimeEnvVar: vi.fn(),
  upsertProjectRuntimeFile: vi.fn(),
  deleteProjectRuntimeFile: vi.fn(),
  updateProject: vi.fn(),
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
  ...mocks,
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

function renderProjectPage(path = '/projects/proj-1/activity', withSidebar = false) {
  return renderWithQuery(
    <ToastProvider>
      <MemoryRouter initialEntries={[path]}>
        {withSidebar && <SidebarProjects />}
        <Routes>
          <Route path="/" element={<div>Dashboard</div>} />
          <Route path="/projects/:id" element={<Project />}>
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
    mocks.deleteProject.mockResolvedValue({ success: true });
    mocks.listActivityEvents.mockResolvedValue({ events: [], hasMore: false });
    mocks.listChatSessions.mockResolvedValue({ sessions: [], total: 0 });
    mocks.getProviderCatalog.mockResolvedValue({ catalogs: [] });
    mocks.listCredentials.mockResolvedValue([]);
    mocks.listAgentProfiles.mockResolvedValue([]);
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
    expect(await screen.findByText('No activity yet.')).toBeInTheDocument();
    expect(mocks.getProject).toHaveBeenCalledWith('proj-1', expect.any(AbortSignal));
    // No PageLayout header — project name is communicated to sidebar via AppShell context
    expect(screen.queryByRole('heading', { name: 'Project One' })).not.toBeInTheDocument();
    expect(mockSetProjectName).toHaveBeenCalledWith('Project One');
  });
});
