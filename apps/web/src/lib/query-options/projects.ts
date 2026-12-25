import type { ProjectDetailResponse } from '@simple-agent-manager/shared';
import { queryOptions, skipToken } from '@tanstack/react-query';

import {
  getArtifactsEnabled,
  getInstantRuntimeEnabled,
  getProject,
  getProjectCredentialAttributionHealth,
  getProjectRuntimeConfig,
  listProjects,
} from '../api';
import { QUERY_PERSIST_MAX_AGE_MS } from '../query-persist-config';
import { PROJECT_CREATE_CONFIG_STALE_TIME_MS } from '../query-stale-times';

/**
 * `gcTime` for the ONE query the persister is allowed to write (`projects/list` —
 * see `query-persist-config.ts`).
 *
 * Applied to that query alone, never as a QueryClient default: a global `gcTime`
 * this long would pin node, workspace and admin-diagnosis data in memory too,
 * which is both a memory regression and data the security review says to keep
 * short-lived.
 *
 * Deliberately NOT applied to `projectDetail`. That query is not persisted, and
 * `useProjectIntentPrefetch` populates it after a 120 ms hover — so a 24 h
 * `gcTime` there would pin one full detail payload per project a user merely
 * scrolled past, with no eviction bound. It keeps the default 5 min instead.
 *
 * Matching the persist `maxAge` keeps the two eviction clocks aligned: a query
 * garbage-collected out of memory would be dropped from the next dehydrate, and a
 * restored entry evicted sooner than `maxAge` would make persistence pointless.
 */
const PERSISTED_QUERY_GC_TIME_MS = QUERY_PERSIST_MAX_AGE_MS;

export const projectQueryKeys = {
  all: (queryScope: string) => ['auth', queryScope, 'projects'] as const,
  lists: (queryScope: string) => [...projectQueryKeys.all(queryScope), 'list'] as const,
  list: (queryScope: string, limit?: number) =>
    [...projectQueryKeys.lists(queryScope), { limit: limit ?? null }] as const,
  details: (queryScope: string) => [...projectQueryKeys.all(queryScope), 'detail'] as const,
  detail: (queryScope: string, projectId: string) =>
    [...projectQueryKeys.details(queryScope), projectId] as const,
  savedCopy: (queryScope: string, projectId: string) =>
    [...projectQueryKeys.all(queryScope), 'saved-copy', projectId] as const,
  artifactsEnabled: (queryScope: string) =>
    [...projectQueryKeys.all(queryScope), 'artifacts-enabled'] as const,
  instantRuntimeEnabled: (queryScope: string) =>
    [...projectQueryKeys.all(queryScope), 'instant-runtime-enabled'] as const,
  runtimeConfig: (queryScope: string, projectId: string) =>
    [...projectQueryKeys.all(queryScope), 'runtime-config', projectId] as const,
  /** One agent secret request (metadata only), read by the in-chat card. */
  secretRequest: (queryScope: string, projectId: string, requestId: string) =>
    [...projectQueryKeys.all(queryScope), 'secret-request', projectId, requestId] as const,
  credentialHealth: (queryScope: string, projectId: string) =>
    [...projectQueryKeys.all(queryScope), 'credential-health', projectId] as const,
};

export function projectListQueryOptions(queryScope: string, limit?: number) {
  return queryOptions({
    queryKey: projectQueryKeys.list(queryScope, limit),
    queryFn: async () => (await listProjects(limit)).projects,
    gcTime: PERSISTED_QUERY_GC_TIME_MS,
  });
}

export function projectDetailQueryOptions(queryScope: string, projectId: string) {
  return queryOptions({
    queryKey: projectQueryKeys.detail(queryScope, projectId),
    queryFn: ({ signal }) => getProject(projectId, signal),
  });
}

/** What a chat needs of its project: its name, its repository and its new-chat defaults. */
export type SavedProjectCopy = Pick<
  ProjectDetailResponse,
  | 'id'
  | 'name'
  | 'repository'
  | 'repoProvider'
  | 'defaultBranch'
  | 'defaultWorkspaceProfile'
  | 'defaultDevcontainerConfigName'
  | 'multiplayerActive'
>;

/**
 * The part of a project's details that may be written to this device. An allow-list, field by
 * field: the response also carries the topics of recent chats, agent-written activity text and
 * the installation id (see `query-persist-config.ts`), and may gain more.
 */
export function savedProjectCopy(project: ProjectDetailResponse): SavedProjectCopy {
  return {
    id: project.id,
    name: project.name,
    repository: project.repository,
    repoProvider: project.repoProvider,
    defaultBranch: project.defaultBranch,
    defaultWorkspaceProfile: project.defaultWorkspaceProfile,
    defaultDevcontainerConfigName: project.defaultDevcontainerConfigName,
    multiplayerActive: project.multiplayerActive,
  };
}

/** A saved copy in the shape the project context carries; everything it does not know is empty. */
export function projectFromSavedCopy(copy: SavedProjectCopy): ProjectDetailResponse {
  return {
    ...copy,
    userId: '',
    description: null,
    installationId: null,
    createdAt: '',
    updatedAt: '',
    summary: {
      repoProvider: copy.repoProvider,
      activeWorkspaceCount: 0,
      activeSessionCount: 0,
      lastActivityAt: null,
      taskCountsByStatus: {},
      linkedWorkspaces: 0,
    },
  };
}

/** Reads the saved copy only. It is written from the loaded project, never fetched. */
export function savedProjectCopyQueryOptions(queryScope: string, projectId: string) {
  return queryOptions<SavedProjectCopy>({
    queryKey: projectQueryKeys.savedCopy(queryScope, projectId),
    queryFn: skipToken,
    gcTime: PERSISTED_QUERY_GC_TIME_MS,
  });
}

export function projectArtifactsEnabledQueryOptions(queryScope: string) {
  return queryOptions({
    queryKey: projectQueryKeys.artifactsEnabled(queryScope),
    queryFn: getArtifactsEnabled,
    staleTime: PROJECT_CREATE_CONFIG_STALE_TIME_MS,
  });
}

export function instantRuntimeEnabledQueryOptions(queryScope: string) {
  return queryOptions({
    queryKey: projectQueryKeys.instantRuntimeEnabled(queryScope),
    queryFn: getInstantRuntimeEnabled,
    staleTime: PROJECT_CREATE_CONFIG_STALE_TIME_MS,
  });
}

export function projectCredentialHealthQueryOptions(queryScope: string, projectId: string) {
  return queryOptions({
    queryKey: projectQueryKeys.credentialHealth(queryScope, projectId),
    queryFn: () => getProjectCredentialAttributionHealth(projectId),
  });
}

export function projectRuntimeConfigQueryOptions(queryScope: string, projectId: string) {
  return queryOptions({
    queryKey: projectQueryKeys.runtimeConfig(queryScope, projectId),
    queryFn: ({ signal }) => getProjectRuntimeConfig(projectId, signal),
    enabled: Boolean(queryScope && projectId),
  });
}
