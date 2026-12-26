import type {
  CapacityPoolScope,
  DefaultCapacityPoolSummary,
  DefaultCapacityPoolUpdateRequest,
  MachinePool,
  ProjectDefaultCapacityPoolsResponse,
} from '@simple-agent-manager/shared';
import { Alert, Button } from '@simple-agent-manager/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { Link } from 'react-router';

import { useProviderCatalog } from '../../hooks/useProviderCatalog';
import { useQueryScope } from '../../hooks/useQueryScope';
import { useToast } from '../../hooks/useToast';
import {
  fetchInstallationDefaultCapacityPools,
  fetchProjectDefaultCapacityPools,
  fetchUserDefaultCapacityPools,
  reconcileInstallationDefaultCapacityPools,
  reconcileProjectDefaultCapacityPools,
  reconcileUserDefaultCapacityPools,
  updateInstallationDefaultCapacityPools,
  updateProjectDefaultCapacityPools,
  updateUserDefaultCapacityPools,
} from '../../lib/api/capacity-pools';
import { ApiClientError } from '../../lib/api/client';
import {
  ownMachinesOnlyTitle,
  POOL_EDIT_CONFLICT_MESSAGE,
  POOL_SCOPE_COPY,
} from '../../lib/compute-pool-copy';
import { buildMachineGroups } from '../../lib/compute-pool-machines';
import { initialSourceOrder, orderableSources } from '../../lib/compute-pool-source-order';
import { machinesInPool, machineStatus } from '../../lib/own-machine';
import { machinesQueryOptions } from '../../lib/query-options';
import { capacityPoolQueryKeys } from '../../lib/query-options/capacity-pools';
import { ComputePoolEditor } from '../compute-pool/ComputePoolEditor';
import { ComputePoolEmptyState } from '../compute-pool/ComputePoolEmptyState';
import { ComputePoolOverview } from '../compute-pool/ComputePoolOverview';
import { TEXT_LINK_CLASS } from '../compute-pool/styles';
import { PoolMachines } from '../machine/PoolMachines';

type DefaultCapacityPoolsPanelProps =
  | { scope?: 'project'; projectId: string }
  | { scope: 'user'; projectId?: never }
  | { scope: 'installation'; projectId?: never };

/**
 * The pool as the editor shows it: only accounts that are still connected. A disconnected or
 * disabled account's source stays in the database (running work can reference it) but is
 * never placed, so it disappears from the pool along with its machines.
 */
function connectedOnly(
  summary: DefaultCapacityPoolSummary | null
): DefaultCapacityPoolSummary | null {
  if (!summary) return null;
  const connected = new Set(
    summary.sources.filter((source) => source.status === 'active').map((source) => source.id)
  );
  if (connected.size === summary.sources.length) return summary;
  return {
    ...summary,
    sources: summary.sources.filter((source) => connected.has(source.id)),
    candidates: summary.candidates.filter((candidate) => connected.has(candidate.capacitySourceId)),
  };
}

/** Permission failures get a plain sentence; anything else keeps the server's message. */
function loadErrorMessage(error: unknown, scope: CapacityPoolScope): string {
  if (error instanceof ApiClientError && (error.status === 401 || error.status === 403)) {
    return scope === 'project'
      ? "You don't have access to this project's compute pool. Ask a project owner or admin."
      : "You don't have access to this compute pool.";
  }
  return error instanceof Error && error.message
    ? error.message
    : 'Could not load the compute pool.';
}

/** Explains that the page shows a pool this scope does not own and cannot edit. */
function FallbackNotice({
  fallbackScope,
  projectId,
}: {
  fallbackScope: CapacityPoolScope;
  projectId: string | null;
}) {
  const ownPool =
    fallbackScope === 'installation' ? (
      <Link to="/admin/infrastructure" className={TEXT_LINK_CLASS}>
        Edit the shared pool
      </Link>
    ) : (
      <Link to="/settings/infrastructure" className={TEXT_LINK_CLASS}>
        Edit your pool
      </Link>
    );
  return (
    <div className="grid gap-1 rounded-md border border-border-default bg-inset px-3 py-2 text-sm">
      <p className="m-0 text-fg-primary">
        {projectId ? 'This project uses' : 'Your work uses'}{' '}
        {fallbackScope === 'installation'
          ? 'the shared compute pool'
          : 'your personal compute pool'}
        . {ownPool}
      </p>
      {projectId && (
        <p className="m-0 text-xs text-fg-muted">
          To give this project machines of its own,{' '}
          <Link
            to={`/projects/${projectId}/settings/accounts?connect=cloud:any`}
            className={TEXT_LINK_CLASS}
          >
            connect a cloud account to the project
          </Link>
          .
        </p>
      )}
    </div>
  );
}

export function DefaultCapacityPoolsPanel(props: DefaultCapacityPoolsPanelProps) {
  const headingId = useId();
  const queryScope = useQueryScope();
  const toast = useToast();
  const queryClient = useQueryClient();
  const scope = props.scope ?? 'project';
  const projectId = scope === 'project' ? (props.projectId ?? null) : null;
  const copy = POOL_SCOPE_COPY[scope];
  const providerCatalog = useProviderCatalog(queryScope, {
    scope,
    projectId: scope === 'project' ? projectId : null,
  });
  const queryKey =
    scope === 'project'
      ? capacityPoolQueryKeys.projectDefaults(queryScope, projectId ?? '')
      : scope === 'user'
        ? capacityPoolQueryKeys.userDefaults(queryScope)
        : capacityPoolQueryKeys.installationDefaults(queryScope);
  const query = useQuery<ProjectDefaultCapacityPoolsResponse>({
    queryKey,
    queryFn: () =>
      scope === 'project'
        ? fetchProjectDefaultCapacityPools(projectId ?? '')
        : scope === 'user'
          ? fetchUserDefaultCapacityPools()
          : fetchInstallationDefaultCapacityPools(),
    enabled: Boolean(queryScope),
  });
  // Bumped after a save, a discard or a conflict, so the editor reopens from the server state.
  const [editorKey, setEditorKey] = useState(0);
  const resetEditor = () => setEditorKey((key) => key + 1);

  const effective = query.data?.effective ?? null;
  const visibleDefault =
    query.data?.defaults.find((item) => item.scope === scope && item.visibility === 'visible')
      ?.summary ?? null;
  // A project pool that holds only other people's machines never serves this person, so show the
  // pool their chats do use (`poolServesSql` in the API decides which one is effective).
  const servesOthersOnly =
    visibleDefault?.sources.length === 0 &&
    effective !== null &&
    effective.pool.id !== visibleDefault.pool.id;
  const ownedDefault = servesOthersOnly ? null : visibleDefault;

  // People's own machines join a personal or a project pool, never the shared one.
  const machinePool = useMemo<MachinePool | null>(() => {
    if (scope === 'user') return { scope };
    return scope === 'project' && projectId ? { scope, projectId } : null;
  }, [scope, projectId]);
  const { data: machineData, isError: machinesFailed } = useQuery({
    ...machinesQueryOptions(queryScope),
    enabled: Boolean(queryScope) && machinePool !== null,
  });
  const ownMachines = machinePool ? machinesInPool(machineData, machinePool) : [];
  const canAddMachine =
    machineData?.registrationEnabled === true &&
    (scope === 'user' || machineData.poolProjects.some((project) => project.id === projectId));
  // A scope that owns a pool always shows it, even when it allows no machines yet, so it
  // stays editable. Otherwise show the pool this scope falls back to, read-only.
  const shown = useMemo(() => connectedOnly(ownedDefault ?? effective), [ownedDefault, effective]);
  const fallbackScope = !ownedDefault && effective ? effective.pool.scope : null;
  // Nothing to set: every choice in the editor is about cloud machines.
  const machinesOnly = Boolean(
    ownedDefault && ownedDefault.sources.length === 0 && ownMachines.length > 0
  );
  // Only the machines tell whether a pool without cloud accounts is empty.
  const machinesUnknown =
    machinePool !== null && !machineData && ownedDefault?.sources.length === 0;
  const canEdit = Boolean(query.data?.policyMutationSupported && ownedDefault);
  const catalogs = providerCatalog.catalogs;
  const groups = useMemo(
    () => (shown ? buildMachineGroups(shown.candidates, catalogs, shown.sources) : []),
    [shown, catalogs]
  );
  const sources = useMemo(() => (shown ? orderableSources(shown, groups) : []), [shown, groups]);

  const reconcileMutation = useMutation({
    mutationFn: () =>
      scope === 'project'
        ? reconcileProjectDefaultCapacityPools(projectId ?? '')
        : scope === 'user'
          ? reconcileUserDefaultCapacityPools()
          : reconcileInstallationDefaultCapacityPools(),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKey, data);
      toast.success('Machine list refreshed');
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : 'Failed to refresh the machine list');
    },
  });
  const updateMutation = useMutation({
    mutationFn: (body: DefaultCapacityPoolUpdateRequest) =>
      scope === 'project'
        ? updateProjectDefaultCapacityPools(projectId ?? '', body)
        : scope === 'user'
          ? updateUserDefaultCapacityPools(body)
          : updateInstallationDefaultCapacityPools(body),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKey, data);
      resetEditor();
      toast.success('Compute pool saved');
    },
    onError: (error) => {
      if (error instanceof ApiClientError && error.status === 409) {
        // Someone else saved this pool after it loaded. Saving again would resend the same stale
        // edit, so show the current pool instead.
        resetEditor();
        void queryClient.invalidateQueries({ queryKey });
        toast.error(POOL_EDIT_CONFLICT_MESSAGE);
        return;
      }
      toast.error(error instanceof Error ? error.message : 'Failed to save the compute pool');
    },
  });

  const busy = reconcileMutation.isPending || updateMutation.isPending;

  return (
    <section
      className="glass-surface grid min-w-0 gap-4 rounded-lg p-4"
      aria-labelledby={headingId}
    >
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 id={headingId} className="sam-type-section-heading m-0 text-fg-primary">
            {copy.title}
          </h2>
          <p className="m-0 mt-1 text-sm text-fg-muted">{copy.description}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            className="border-transparent text-fg-muted hover:text-fg-primary"
            loading={reconcileMutation.isPending}
            disabled={busy || !queryScope || (scope === 'project' && !projectId)}
            title="Read the machine list from the cloud account again. Machines you turned off stay off."
            aria-label="Refresh machine list"
            onClick={() => reconcileMutation.mutate()}
          >
            <RefreshCw
              size={14}
              aria-hidden
              className={reconcileMutation.isPending ? 'animate-spin' : undefined}
            />
            Refresh
          </Button>
        </div>
      </div>

      {shown?.diagnostics?.includes('catalog-refresh-failed') && (
        <Alert variant="warning">
          Machine list refresh failed. Check the connected cloud accounts, then select Refresh to
          retry.
        </Alert>
      )}

      {query.isLoading && !query.data ? (
        <p className="m-0 text-sm text-fg-muted" role="status">
          Loading compute pool…
        </p>
      ) : (
        <>
          {query.isError && <Alert variant="error">{loadErrorMessage(query.error, scope)}</Alert>}
          {machinePool && query.data && (
            <PoolMachines pool={machinePool} machines={ownMachines} canAdd={canAddMachine} />
          )}
          {query.data &&
            (machinesUnknown ? (
              machinesFailed ? (
                <Alert variant="error">
                  Could not load your own machines, so this pool cannot be shown. Reload the page to
                  try again.
                </Alert>
              ) : (
                <p className="m-0 text-sm text-fg-muted" role="status">
                  Loading your machines…
                </p>
              )
            ) : machinesOnly ? (
              <p className="m-0 text-sm text-fg-muted">
                {ownMachinesOnlyTitle(ownMachines.length)}
              </p>
            ) : canEdit && shown ? (
              <ComputePoolEditor
                key={editorKey}
                pool={shown.pool}
                groups={groups}
                sources={sources}
                initialOrder={initialSourceOrder(sources, shown.pool.sourceOrder)}
                ownMachineCount={ownMachines.length}
                ownMachineOnline={ownMachines.some(
                  (machine) => machineStatus(machine)?.label === 'Online'
                )}
                saving={updateMutation.isPending}
                onDiscard={resetEditor}
                onSave={(request) => updateMutation.mutate(request)}
              />
            ) : shown ? (
              <ComputePoolOverview
                summary={shown}
                groups={groups}
                sources={sources}
                projectId={projectId}
                placementSettings={query.data.placementSettings}
                notice={
                  fallbackScope && fallbackScope !== scope ? (
                    <FallbackNotice fallbackScope={fallbackScope} projectId={projectId} />
                  ) : undefined
                }
              />
            ) : (
              <ComputePoolEmptyState
                scope={scope}
                projectId={projectId}
                shared={query.data.effectiveSummary}
                placementSettings={query.data.placementSettings}
              />
            ))}
        </>
      )}

      {query.isFetching && query.data && (
        <p className="m-0 text-xs text-fg-muted" role="status">
          Refreshing…
        </p>
      )}
    </section>
  );
}
