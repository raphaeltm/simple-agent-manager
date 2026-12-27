import type { ProjectDetailResponse } from '@simple-agent-manager/shared';
import { Alert, PageLayout, Spinner } from '@simple-agent-manager/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo } from 'react';
import { Outlet, useLocation, useParams } from 'react-router';

import { useAppShell } from '../components/AppShell';
import { useAuth } from '../components/AuthProvider';
import { LoadingPane } from '../components/LoadingPane';
import { useIsMobile } from '../hooks/useIsMobile';
import { ApiClientError } from '../lib/api/client';
import {
  mcpConnectionsQueryOptions,
  projectDetailQueryOptions,
  projectFromSavedCopy,
  projectQueryKeys,
  projectRuntimeConfigQueryOptions,
  savedProjectCopy,
  savedProjectCopyQueryOptions,
} from '../lib/query-options';
import { savedChatFirstAllowed } from '../lib/saved-identity';
import { isFullBleedRoute, isProjectChatRoute } from '../lib/shell-routes';
import { ChatLoadingLayout } from './project-chat/ChatLoadingLayout';
import { ProjectContext } from './ProjectContext';

export function Project() {
  const { id: projectId } = useParams<{ id: string }>();
  const location = useLocation();
  const isMobile = useIsMobile();
  const { setProjectName } = useAppShell();
  const { user } = useAuth();
  const queryScope = user?.id ?? '';
  const queryClient = useQueryClient();
  const projectQuery = useQuery({
    ...projectDetailQueryOptions(queryScope, projectId ?? ''),
    enabled: Boolean(projectId && queryScope),
  });
  const loadedProject = (projectQuery.data ?? null) as ProjectDetailResponse | null;

  // In the installed app a chat opens from a short copy of its project until the details load.
  // Only the chat: settings and other pages would show or edit what the copy leaves out. A
  // project the server refuses is not shown from the copy either. A browser tab never has a
  // copy: it writes none, and does not load the installed app's (`useQueryCachePersistence`).
  const { data: savedCopy } = useQuery(savedProjectCopyQueryOptions(queryScope, projectId ?? ''));
  const isRefused =
    projectQuery.error instanceof ApiClientError &&
    [401, 403, 404].includes(projectQuery.error.status);
  const savedProject = useMemo(
    () => (savedCopy ? projectFromSavedCopy(savedCopy) : null),
    [savedCopy]
  );
  const project =
    loadedProject ?? (isProjectChatRoute(location.pathname) && !isRefused ? savedProject : null);
  useEffect(() => {
    if (!loadedProject || !queryScope || !savedChatFirstAllowed()) return;
    queryClient.setQueryData(
      projectQueryKeys.savedCopy(queryScope, loadedProject.id),
      savedProjectCopy(loadedProject)
    );
  }, [loadedProject, queryClient, queryScope]);
  useEffect(() => {
    if (!isRefused || !projectId) return;
    // Without it the next open waits for the server instead of showing the chat first.
    queryClient.removeQueries({ queryKey: projectQueryKeys.savedCopy(queryScope, projectId) });
  }, [isRefused, projectId, queryClient, queryScope]);
  const refetchProject = projectQuery.refetch;
  const projectLoading = Boolean(projectId) && projectQuery.isPending && project === null;
  const error =
    project === null
      ? projectQuery.error instanceof Error
        ? projectQuery.error.message
        : projectQuery.error
          ? 'Failed to load project'
          : null
      : null;

  // Chat routes, and the comment reader (a conversation with its own scroller), get a
  // full-bleed layout (no PageLayout wrapper)
  const isChatRoute = isFullBleedRoute(location.pathname);

  const isSettingsRoute = /\/settings(?:\/|$)/.test(location.pathname);
  const independentSettings = /\/settings\/(runtime|deploy)(?:\/|$)/.test(location.pathname);
  useEffect(() => {
    if (!projectId || !queryScope || !isSettingsRoute) return;
    void import('./ProjectSettings').catch(() => undefined);
    if (/\/settings\/runtime\/?$/.test(location.pathname)) {
      void queryClient.prefetchQuery(projectRuntimeConfigQueryOptions(queryScope, projectId));
      void queryClient.prefetchQuery(mcpConnectionsQueryOptions(queryScope, projectId));
    }
  }, [isSettingsRoute, location.pathname, projectId, queryClient, queryScope]);
  const renderSettingsWhileLoading = independentSettings && projectLoading;

  const loadProject = useCallback(async () => {
    await Promise.all([
      refetchProject(),
      queryClient.invalidateQueries({ queryKey: projectQueryKeys.lists(queryScope) }),
    ]);
  }, [queryClient, queryScope, refetchProject]);

  // Push project name up to AppShell for sidebar display
  useEffect(() => {
    setProjectName(project?.name);
    return () => setProjectName(undefined);
  }, [project?.name, setProjectName]);

  // Hooks must run unconditionally, so this memo is computed even on renders
  // where projectId is still undefined (before the "Project ID is missing"
  // guard below returns). The '' fallback is never actually consumed — every
  // code path that reads contextValue.projectId runs after that guard.
  const contextValue = useMemo(
    () => ({
      projectId: projectId ?? '',
      project,
      isSavedCopy: project !== null && loadedProject === null,
      reload: loadProject,
    }),
    [projectId, project, loadedProject, loadProject]
  );

  if (!projectId) {
    return (
      <PageLayout title="Project" maxWidth="xl">
        <Alert variant="error">Project ID is missing.</Alert>
      </PageLayout>
    );
  }

  // ---------------------------------------------------------------------------
  // Chat route: full-bleed layout (no PageLayout, no max-width, no padding)
  // ---------------------------------------------------------------------------
  if (isChatRoute) {
    return (
      <div className="flex-1 min-h-0 flex flex-col">
        {projectLoading ? (
          // Only the chat has a chats pane to reserve; the agent chat and comment reader
          // centre their loading state across the full width.
          isProjectChatRoute(location.pathname) ? (
            <ChatLoadingLayout testId="project-loading" />
          ) : (
            <LoadingPane testId="project-loading" />
          )
        ) : !project ? (
          <div className="p-4">
            <Alert variant="error">{error ?? 'Project not found.'}</Alert>
          </div>
        ) : (
          <>
            {error && (
              <div className="p-4 pb-0">
                <Alert variant="error">{error}</Alert>
              </div>
            )}
            <ProjectContext.Provider value={contextValue}>
              <Outlet />
            </ProjectContext.Provider>
          </>
        )}
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // Non-chat routes: content with max-width and padding (no desktop header bar)
  // ---------------------------------------------------------------------------
  return (
    <div className={`min-h-screen min-w-0 overflow-x-hidden ${isMobile ? 'flex flex-col' : ''}`}>
      <main
        aria-label={project?.name ? `${project.name} — Project` : 'Project'}
        className={`max-w-[80rem] w-full mx-auto min-w-0 ${isMobile ? 'flex flex-col flex-1 min-h-0' : ''}`}
        style={
          isMobile
            ? { padding: 'var(--sam-space-3) var(--sam-space-3)' }
            : { padding: 'var(--sam-space-8) clamp(var(--sam-space-3), 3vw, var(--sam-space-4))' }
        }
      >
        {projectLoading && !renderSettingsWhileLoading ? (
          <div className="flex items-center gap-2 mt-4">
            <Spinner size="md" />
            <span>Loading project...</span>
          </div>
        ) : !project && !renderSettingsWhileLoading ? (
          <div className="mt-4">
            <Alert variant="error">{error ?? 'Project not found.'}</Alert>
          </div>
        ) : (
          /*
           * `min-w-0 [&>*]:max-w-full` is a structural guard, not cosmetic.
           * This is a COLUMN flex container, so a page root that uses `mx-auto`
           * (auto cross-axis margins) loses `align-items: stretch` and falls
           * back to fit-content sizing, which `min-width: auto` then floors at
           * the subtree's min-content width. A single `truncate`
           * (white-space: nowrap) heading makes that min-content the FULL
           * untruncated string, so one long name can push the page past the
           * viewport — where the ancestors' `overflow-x-hidden` silently clips
           * it instead of scrolling. Clamping children to this wrapper's width
           * stops any project page from shearing off-screen.
           */
          <div
            className={`flex flex-col flex-1 min-h-0 min-w-0 [&>*]:max-w-full ${isMobile ? 'mt-2' : 'mt-3'}`}
          >
            <ProjectContext.Provider value={contextValue}>
              <Outlet />
            </ProjectContext.Provider>
          </div>
        )}
      </main>
    </div>
  );
}
