import {
  DEFAULT_WORKSPACE_IDLE_TIMEOUT_MS,
  MAX_WORKSPACE_IDLE_TIMEOUT_MS,
  MIN_WORKSPACE_IDLE_TIMEOUT_MS,
} from '@simple-agent-manager/shared';
import { Button, Tabs } from '@simple-agent-manager/ui';
import { useEffect, useRef, useState } from 'react';
import { Navigate, Outlet, useLocation, useNavigate } from 'react-router';

import { ProjectAccountsSection } from '../components/accounts/ProjectAccountsSection';
import { DeploymentSettings } from '../components/DeploymentSettings';
import { McpServersManager } from '../components/mcp-servers/McpServersManager';
import { DefaultCapacityPoolsPanel } from '../components/project-settings/DefaultCapacityPoolsPanel';
import { ProjectMembersSection } from '../components/project-settings/ProjectMembersSection';
import { ProjectRuntimeConfigSection } from '../components/project-settings/ProjectRuntimeConfigSection';
import { RepositoryAccessSettings } from '../components/RepositoryAccessSettings';
import {
  deserializeResourceRequirements,
  EMPTY_RESOURCE_STATE,
  hasValidationErrors,
  type ResourceRequirementsFormState,
  ResourceRequirementsInput,
  type ResourceValidationErrors,
  serializeResourceRequirements,
  validateResourceState,
} from '../components/resource-requirements';
import { ScalingSettings } from '../components/ScalingSettings';
import { useDeleteProject } from '../hooks/useProjectData';
import { useQueryScope } from '../hooks/useQueryScope';
import { useToast } from '../hooks/useToast';
import { updateProject } from '../lib/api';
import { useProjectContext } from './ProjectContext';

/**
 * Re-exported so `App.tsx`'s `lazyNamed(() => import('./pages/ProjectSettings'),
 * 'ProjectSettingsAgents')` route wiring keeps resolving this name after the
 * Agents tab moved to its own file (`.claude/rules/18-file-size-limits.md`).
 */
export { ProjectSettingsAgents } from '../components/project-settings/ProjectSettingsAgentsTab';

const PROJECT_SETTINGS_TABS = [
  { id: 'general', label: 'General', path: 'general' },
  { id: 'access', label: 'Access', path: 'access' },
  { id: 'accounts', label: 'Accounts', path: 'accounts' },
  { id: 'agents', label: 'Agents', path: 'agents' },
  { id: 'infrastructure', label: 'Infrastructure', path: 'infrastructure' },
  { id: 'runtime', label: 'Runtime', path: 'runtime' },
  { id: 'deploy', label: 'Deploy', path: 'deploy' },
];

export function ProjectSettings() {
  const { projectId, project } = useProjectContext();

  return (
    <div className="grid gap-4 min-w-0">
      <div className="grid gap-1 min-w-0">
        <h1 className="sam-type-page-title m-0 text-fg-primary">Project Settings</h1>
        <div className="min-h-4 text-xs text-fg-muted truncate">{project?.name}</div>
      </div>

      <Tabs
        tabs={PROJECT_SETTINGS_TABS}
        basePath={`/projects/${projectId}/settings`}
        className="rounded-md border border-border-default"
      />

      <Outlet />
    </div>
  );
}

export function ProjectSettingsIndexRedirect() {
  const location = useLocation();
  const target = /gcp_deploy_(setup|error)=/.test(location.search)
    ? `deploy${location.search}`
    : 'general';

  return <Navigate to={target} replace />;
}

export function ProjectSettingsGeneral() {
  const toast = useToast();
  const navigate = useNavigate();
  const { projectId, project, reload } = useProjectContext();
  const { deleteProject } = useDeleteProject(useQueryScope());
  const [projectName, setProjectName] = useState(project?.name ?? '');
  const [savingName, setSavingName] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (project) setProjectName(project.name);
  }, [project]);

  const handleSaveName = async () => {
    const trimmed = projectName.trim();
    if (!trimmed || trimmed === project?.name) return;
    setSavingName(true);
    try {
      await updateProject(projectId, { name: trimmed });
      await reload();
      toast.success('Project renamed');
    } catch (err) {
      setProjectName(project?.name ?? '');
      toast.error(err instanceof Error ? err.message : 'Failed to rename project');
    } finally {
      setSavingName(false);
    }
  };

  const handleDeleteProject = async () => {
    setDeleting(true);
    try {
      await deleteProject(projectId);
      toast.success('Project deleted');
      navigate('/');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete project');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="grid gap-4 min-w-0">
      <section className="glass-surface rounded-lg p-4 grid gap-3">
        <div>
          <h2 className="sam-type-section-heading m-0 text-fg-primary">Project Name</h2>
          <p className="m-0 mt-1 text-xs text-fg-muted">The display name for this project.</p>
        </div>
        <div className="flex gap-2 items-end">
          <input
            type="text"
            aria-label="Project name"
            value={projectName}
            onChange={(e) => setProjectName(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleSaveName();
            }}
            className="flex-1 py-1.5 px-2.5 min-h-9 border border-border-default rounded-sm bg-inset text-fg-primary text-[0.8125rem] font-[inherit] box-border"
          />
          <Button
            size="sm"
            loading={savingName}
            disabled={savingName || !projectName.trim() || projectName.trim() === project?.name}
            onClick={() => void handleSaveName()}
          >
            Rename
          </Button>
        </div>
      </section>

      <section className="bg-[color-mix(in_srgb,var(--sam-glass-nested-bg)_60%,transparent)] rounded-lg border border-danger p-4 grid gap-3">
        <div>
          <h2 className="sam-type-section-heading m-0 text-danger">Danger Zone</h2>
          <p className="m-0 mt-1 text-xs text-fg-muted">
            Permanently delete this project and all associated data. This action cannot be undone.
          </p>
        </div>
        {!showDeleteConfirm ? (
          <div>
            <Button variant="danger" size="sm" onClick={() => setShowDeleteConfirm(true)}>
              Delete Project
            </Button>
          </div>
        ) : (
          <div className="grid gap-2">
            <p className="m-0 text-sm text-fg-primary">
              Type <strong>{project?.name}</strong> to confirm deletion:
            </p>
            <input
              type="text"
              aria-label="Confirm project name"
              value={deleteConfirmText}
              onChange={(e) => setDeleteConfirmText(e.currentTarget.value)}
              placeholder={project?.name ?? ''}
              className="py-1.5 px-2.5 min-h-9 border border-danger rounded-sm bg-inset text-fg-primary text-[0.8125rem] font-[inherit] box-border"
            />
            <div className="flex gap-2">
              <Button
                variant="danger"
                size="sm"
                loading={deleting}
                disabled={deleting || deleteConfirmText !== project?.name}
                onClick={() => void handleDeleteProject()}
              >
                Permanently Delete
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={deleting}
                onClick={() => {
                  setShowDeleteConfirm(false);
                  setDeleteConfirmText('');
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

export function ProjectSettingsAccess() {
  const { projectId, project } = useProjectContext();

  return (
    <div className="grid gap-4 min-w-0">
      {project && <RepositoryAccessSettings project={project} />}
      <ProjectMembersSection projectId={projectId} />
    </div>
  );
}

export function ProjectSettingsAccounts() {
  const { projectId, project } = useProjectContext();

  return (
    <ProjectAccountsSection projectId={projectId} projectName={project?.name ?? 'This project'} />
  );
}

export function ProjectSettingsInfrastructure() {
  const toast = useToast();
  const { projectId, project, reload } = useProjectContext();
  const [resourceReqs, setResourceReqs] = useState<ResourceRequirementsFormState>({
    ...EMPTY_RESOURCE_STATE,
  });
  const [savingResources, setSavingResources] = useState(false);
  const [resourceErrors, setResourceErrors] = useState<ResourceValidationErrors>({});
  const [legacyCleared, setLegacyCleared] = useState(false);
  const [workspaceIdleTimeoutMs, setWorkspaceIdleTimeoutMs] = useState<number>(
    project?.workspaceIdleTimeoutMs ?? DEFAULT_WORKSPACE_IDLE_TIMEOUT_MS
  );
  const [savingWorkspaceTimeout, setSavingWorkspaceTimeout] = useState(false);
  const resourceDirtyRef = useRef(false);
  const lastProjectIdRef = useRef<string | null>(null);

  const legacyVmSize = project?.defaultVmSize ?? null;

  useEffect(() => {
    if (!project) return;
    const isProjectSwitch = lastProjectIdRef.current !== project.id;
    lastProjectIdRef.current = project.id;
    // Always sync timeout (it has its own save button, no dirty tracking needed)
    setWorkspaceIdleTimeoutMs(project.workspaceIdleTimeoutMs ?? DEFAULT_WORKSPACE_IDLE_TIMEOUT_MS);
    // Only reset resource draft on project switch or when not dirty
    if (isProjectSwitch || !resourceDirtyRef.current) {
      setResourceReqs(deserializeResourceRequirements(project.resourceRequirementsJson));
      setLegacyCleared(false);
      resourceDirtyRef.current = false;
    }
  }, [project]);

  const handleSaveResources = async () => {
    const resErrors = validateResourceState(resourceReqs);
    setResourceErrors(resErrors);
    if (hasValidationErrors(resErrors)) {
      toast.error('Fix resource requirement errors before saving');
      return;
    }
    setSavingResources(true);
    try {
      const json = serializeResourceRequirements(resourceReqs);
      await updateProject(projectId, {
        defaultVmSize: legacyCleared ? null : (legacyVmSize ?? undefined),
        resourceRequirementsJson: json,
      });
      resourceDirtyRef.current = false;
      await reload();
      toast.success('Default resource requirements saved');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update resources');
    } finally {
      setSavingResources(false);
    }
  };

  const handleSaveWorkspaceTimeout = async () => {
    setSavingWorkspaceTimeout(true);
    try {
      await updateProject(projectId, { workspaceIdleTimeoutMs });
      await reload();
      toast.success('Workspace idle timeout saved');
    } catch (err) {
      setWorkspaceIdleTimeoutMs(
        project?.workspaceIdleTimeoutMs ?? DEFAULT_WORKSPACE_IDLE_TIMEOUT_MS
      );
      toast.error(err instanceof Error ? err.message : 'Failed to update timeout');
    } finally {
      setSavingWorkspaceTimeout(false);
    }
  };

  return (
    <div className="grid gap-4">
      <section className="glass-surface rounded-lg p-4 grid gap-3">
        <div>
          <h2 className="sam-type-section-heading m-0 text-fg-primary">Default Resources</h2>
          <p className="m-0 mt-1 text-xs text-fg-muted">
            Minimum resource requirements for new workspaces. Leave blank to use platform defaults.
          </p>
        </div>
        <ResourceRequirementsInput
          value={resourceReqs}
          onChange={(next) => {
            setResourceReqs(next);
            setResourceErrors({});
            resourceDirtyRef.current = true;
          }}
          onClearLegacy={() => {
            setLegacyCleared(true);
            resourceDirtyRef.current = true;
          }}
          disabled={savingResources}
          legacyVmSize={legacyCleared ? null : legacyVmSize}
          inheritLabel="platform default"
          errors={resourceErrors}
        />
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void handleSaveResources()}
            loading={savingResources}
            disabled={savingResources}
          >
            Save
          </Button>
        </div>
      </section>

      <section className="glass-surface rounded-lg p-4 grid gap-3">
        <div>
          <h2 className="sam-type-section-heading m-0 text-fg-primary">Workspace Idle Timeout</h2>
          <p className="m-0 mt-1 text-xs text-fg-muted">
            How long workspaces stay active when idle. Workspaces with no messages or terminal
            activity beyond the timeout are automatically cleaned up.
          </p>
        </div>
        <div>
          <label htmlFor="workspace-idle-timeout" className="sr-only">
            Workspace idle timeout
          </label>
          <div className="flex items-center gap-3">
            <input
              id="workspace-idle-timeout"
              type="range"
              min={MIN_WORKSPACE_IDLE_TIMEOUT_MS}
              max={MAX_WORKSPACE_IDLE_TIMEOUT_MS}
              step={MIN_WORKSPACE_IDLE_TIMEOUT_MS}
              value={workspaceIdleTimeoutMs}
              onChange={(e) => setWorkspaceIdleTimeoutMs(Number(e.target.value))}
              aria-valuetext={
                workspaceIdleTimeoutMs >= 60 * 60 * 1000
                  ? `${(workspaceIdleTimeoutMs / (60 * 60 * 1000)).toFixed(1)} hours`
                  : `${(workspaceIdleTimeoutMs / (60 * 1000)).toFixed(0)} minutes`
              }
              className="flex-1 accent-[var(--sam-color-accent-primary)] h-2 cursor-pointer"
            />
            <span
              aria-live="polite"
              aria-atomic="true"
              className="text-sm text-fg-primary font-medium min-w-[4rem] text-right tabular-nums"
            >
              {workspaceIdleTimeoutMs >= 60 * 60 * 1000
                ? `${(workspaceIdleTimeoutMs / (60 * 60 * 1000)).toFixed(1)}h`
                : `${(workspaceIdleTimeoutMs / (60 * 1000)).toFixed(0)}m`}
            </span>
          </div>
          <p className="m-0 mt-1 text-xs text-fg-muted">
            Default: {DEFAULT_WORKSPACE_IDLE_TIMEOUT_MS / (60 * 60 * 1000)}h. Range: 30m - 24h.
          </p>
        </div>
        <div className="flex justify-end">
          <Button
            size="sm"
            loading={savingWorkspaceTimeout}
            disabled={
              savingWorkspaceTimeout ||
              workspaceIdleTimeoutMs ===
                (project?.workspaceIdleTimeoutMs ?? DEFAULT_WORKSPACE_IDLE_TIMEOUT_MS)
            }
            onClick={() => void handleSaveWorkspaceTimeout()}
          >
            Save
          </Button>
        </div>
      </section>

      <DefaultCapacityPoolsPanel projectId={projectId} />

      {project && <ScalingSettings projectId={projectId} project={project} reload={reload} />}
    </div>
  );
}

export function ProjectSettingsRuntime() {
  const { projectId } = useProjectContext();
  const queryScope = useQueryScope();

  // MCP servers live beside env vars and files because they are the same class of thing:
  // project-scoped configuration injected into every agent session in this project.
  // Write authorization is enforced server-side (`secret:write`), matching how the runtime
  // env-var and file controls above already behave.
  return (
    <div className="w-full min-w-0 space-y-8">
      <ProjectRuntimeConfigSection projectId={projectId} />
      <McpServersManager projectId={projectId} queryScope={queryScope} />
    </div>
  );
}

export function ProjectSettingsDeploy() {
  const { projectId } = useProjectContext();

  return <DeploymentSettings projectId={projectId} />;
}
