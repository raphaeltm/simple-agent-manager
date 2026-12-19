import type { ProjectDetailResponse, ProjectSummary } from '@simple-agent-manager/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { deleteProject } from '../lib/api';
import { PROJECT_POLL_INTERVAL_MS } from '../lib/project-query-config';
import {
  projectDetailQueryOptions,
  projectListQueryOptions,
  projectQueryKeys,
} from '../lib/query-options';

interface UseProjectListOptions {
  queryScope: string;
  limit?: number;
  pollInterval?: number;
}

interface UseProjectListResult {
  projects: ProjectSummary[];
  loading: boolean;
  isRefreshing: boolean;
  error: string | null;
  refresh: () => void;
}

export function useProjectList(options: UseProjectListOptions): UseProjectListResult {
  const { queryScope, limit, pollInterval = PROJECT_POLL_INTERVAL_MS } = options;
  const query = useQuery({
    ...projectListQueryOptions(queryScope, limit),
    enabled: Boolean(queryScope),
    refetchInterval: pollInterval > 0 ? pollInterval : false,
  });

  return {
    projects: query.data ?? [],
    loading: query.isPending && query.data === undefined,
    isRefreshing: query.isFetching && query.data !== undefined,
    error:
      query.data === undefined
        ? query.error instanceof Error
          ? query.error.message
          : query.error
            ? 'Failed to load projects'
            : null
        : null,
    refresh: () => {
      void query.refetch();
    },
  };
}

interface UseProjectDetailResult {
  project:
    (ProjectDetailResponse & { recentSessions?: unknown[]; recentActivity?: unknown[] }) | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

export function useProjectDetail(
  projectId: string | undefined,
  queryScope: string
): UseProjectDetailResult {
  const query = useQuery({
    ...projectDetailQueryOptions(queryScope, projectId ?? ''),
    enabled: Boolean(projectId && queryScope),
  });

  return {
    project: (query.data ?? null) as UseProjectDetailResult['project'],
    loading: Boolean(projectId) && query.isPending && query.data === undefined,
    error:
      query.data === undefined
        ? query.error instanceof Error
          ? query.error.message
          : query.error
            ? 'Failed to load project'
            : null
        : null,
    refresh: () => {
      void query.refetch();
    },
  };
}

/**
 * Delete a project and drop it from every cached project list at once.
 *
 * The project list is shared by the sidebar, the dashboard and the Projects page, polls
 * only every 30-60 s, and is persisted to IndexedDB (`projects/list` is on the
 * persistence allowlist). Without this, a deleted project stayed in the sidebar and on
 * the dashboard until the next poll, including across page reloads, which read to the
 * user as "my deleted project came back".
 *
 * The detail query is left alone: the deleting page is usually still mounted when this
 * resolves, and removing an observed query would refetch it into a 404. It is not
 * persisted, so it simply expires.
 */
export function useDeleteProject(queryScope: string): {
  deleteProject: (projectId: string) => Promise<void>;
  isDeleting: boolean;
} {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (projectId: string) => {
      await deleteProject(projectId);
      return projectId;
    },
    onSuccess: (projectId) => {
      queryClient.setQueriesData<ProjectSummary[]>(
        { queryKey: projectQueryKeys.lists(queryScope) },
        (projects) => projects?.filter((project) => project.id !== projectId)
      );
      // Not awaited: callers navigate away on success and must not wait on a list poll.
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.lists(queryScope) });
    },
  });

  return {
    deleteProject: async (projectId: string) => {
      await mutation.mutateAsync(projectId);
    },
    isDeleting: mutation.isPending,
  };
}
