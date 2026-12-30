import '../styles/workspace-chrome.css';

import type { Event, NodeResponse, WorkspaceResponse } from '@simple-agent-manager/shared';
import { Alert, Button, PageLayout, Skeleton } from '@simple-agent-manager/ui';
import { useQuery } from '@tanstack/react-query';
import { Rocket } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';

import { MachineTools } from '../components/machine/MachineTools';
import { OwnMachineActions } from '../components/machine/OwnMachineActions';
import { DockerSection } from '../components/node/DockerSection';
import { LogsSection } from '../components/node/LogsSection';
import { NodeEventsSection } from '../components/node/NodeEventsSection';
import { NodeOverviewSection } from '../components/node/NodeOverviewSection';
import { NodeWorkspacesSection } from '../components/node/NodeWorkspacesSection';
import { SoftwareSection } from '../components/node/SoftwareSection';
import { SystemResourcesSection } from '../components/node/SystemResourcesSection';
import { useNodeSystemInfo } from '../hooks/useNodeSystemInfo';
import { useProviderCatalog } from '../hooks/useProviderCatalog';
import { useQueryScope } from '../hooks/useQueryScope';
import { useToast } from '../hooks/useToast';
import { useVisibilityAwarePoll } from '../hooks/useVisibilityAwarePoll';
import {
  confirmNodeManualDeletion,
  deleteNode,
  deleteWorkspace,
  getNode,
  isStopKeptChatSleeping,
  listNodeEvents,
  listWorkspaces,
  restartWorkspace,
  stopNode,
  stopWorkspace,
} from '../lib/api';
import { NODE_DETAIL_POLL_MS, NODE_EVENTS_POLL_MS } from '../lib/poll-intervals';
import { machinesQueryOptions } from '../lib/query-options';

/** Statuses SAM leaves a node in after its own teardown attempt failed. */
const MANUAL_DELETION_NODE_STATUSES: readonly string[] = ['destroying', 'deleting', 'error'];

/** A chat is open in these: its agent stops when the machine's Docker restarts. */
const OPEN_WORKSPACE_STATUSES: readonly string[] = ['creating', 'running', 'recovery'];

export function Node() {
  const navigate = useNavigate();
  const { id } = useParams<{ id: string }>();
  const toast = useToast();

  const queryScope = useQueryScope();
  const { catalogs } = useProviderCatalog(queryScope);
  const [node, setNode] = useState<NodeResponse | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceResponse[]>([]);
  const [events, setEvents] = useState<Event[]>([]);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [stopping, setStopping] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { systemInfo, loading: sysInfoLoading } = useNodeSystemInfo(id, node?.status);
  const isOwnMachine = node?.nodeClass === 'user-owned';
  // Shares the owner-scoped query with MachineTools/OwnMachineActions; no separate request.
  const { data: machines } = useQuery({
    ...machinesQueryOptions(queryScope),
    enabled: isOwnMachine,
  });
  const ownMachine = machines?.machines.find((machine) => machine.nodeId === id);
  // Docker is a Linux requirement. Do not show a missing-Docker panel while a Mac is loading.
  const showDocker = !isOwnMachine || ownMachine?.os === 'linux';
  const isDeploymentNode = node?.nodeRole === 'deployment';
  // SAM's own teardown already failed for these. The API makes the final call.
  const canConfirmManualDeletion =
    !!node && !isOwnMachine && MANUAL_DELETION_NODE_STATUSES.includes(node.status as string);
  const deploymentEnvironments = node?.deploymentEnvironments ?? [];

  const loadNode = useCallback(async () => {
    if (!id) return;

    try {
      setError(null);
      const [nodeResponse, workspaceResponse] = await Promise.all([
        getNode(id),
        listWorkspaces(undefined, id),
      ]);
      setNode(nodeResponse);
      setWorkspaces(workspaceResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load node');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void loadNode();
  }, [loadNode]);

  // Paused on hidden tabs; refreshes immediately on return if stale.
  useVisibilityAwarePoll(loadNode, NODE_DETAIL_POLL_MS, { enabled: Boolean(id) });

  // Fetch node events via control plane proxy (vm-* DNS records lack SSL termination)
  const nodeIsRunning = node?.status === 'running';
  const fetchEvents = useCallback(async () => {
    if (!id) return;
    try {
      const data = await listNodeEvents(id, 50);
      setEvents(data.events || []);
      setEventsError(null);
    } catch (err) {
      setEventsError(err instanceof Error ? err.message : 'Failed to load events');
    }
  }, [id]);

  useEffect(() => {
    if (!id || !nodeIsRunning) return;
    void fetchEvents();
  }, [id, nodeIsRunning, fetchEvents]);

  useVisibilityAwarePoll(fetchEvents, NODE_EVENTS_POLL_MS, {
    enabled: Boolean(id) && nodeIsRunning,
  });

  const handleStop = async () => {
    if (!id || !node) return;

    const confirmed = window.confirm(
      `Stop node "${node.name}"? This stops all workspaces and agent sessions on the node.`
    );
    if (!confirmed) return;

    const prevNode = node;
    const prevWorkspaces = workspaces;
    setNode({ ...node, status: 'stopping' });
    setWorkspaces((ws) =>
      ws.map((w) =>
        w.status === 'running' || w.status === 'recovery'
          ? { ...w, status: 'stopping' as const }
          : w
      )
    );
    setStopping(true);
    try {
      await stopNode(id);
      toast.success('Node stopping');
    } catch (err) {
      setNode(prevNode);
      setWorkspaces(prevWorkspaces);
      toast.error(err instanceof Error ? err.message : 'Failed to stop node');
    } finally {
      setStopping(false);
    }
  };

  const deploymentEnvSummary =
    deploymentEnvironments.length > 0
      ? `${deploymentEnvironments.length} deployment environment${deploymentEnvironments.length === 1 ? '' : 's'}: ${deploymentEnvironments.map((env) => env.name).join(', ')}`
      : 'deployment environments currently listed on this node';

  const handleDelete = async () => {
    if (!id || !node) return;

    if (isDeploymentNode) {
      const confirmed = window.confirm(
        `This is a deployment node ("${node.name}") hosting ${deploymentEnvSummary}. Deleting it here destroys the node infrastructure and affects ALL hosted environments, but it does not perform each environment's volume teardown.\n\nFor full per-environment teardown, use Destroy on the project Deployments page.\n\nContinue with node-only deletion?`
      );
      if (!confirmed) return;
    } else {
      const confirmed = window.confirm(
        `Delete node "${node.name}"? This permanently deletes the node and all attached workspaces/sessions.`
      );
      if (!confirmed) return;
    }

    try {
      setDeleting(true);
      await deleteNode(id);
      toast.success('Node deleted');
      navigate('/nodes');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete node');
      setDeleting(false);
    }
  };

  const handleConfirmManualDeletion = async () => {
    if (!id || !node) return;
    const server = node.cloudProvider
      ? `this node's ${node.cloudProvider} server`
      : "this node's server";
    // Removal runs the same cleanup as node-only deletion, so a deployment node's
    // owner gets the same warning about the environments it hosts.
    const deploymentImpact = isDeploymentNode
      ? `\n\nThis is a deployment node hosting ${deploymentEnvSummary}. Removing it affects ALL hosted environments and does not perform each environment's volume teardown; use Destroy on the project Deployments page for that.`
      : '';
    const confirmed = window.confirm(
      `SAM could not delete ${server}. Only continue if you have already deleted it yourself in your cloud provider's console.\n\nSAM will stop tracking this node. It will not delete anything at your provider.${deploymentImpact}\n\nContinue and stop tracking it?`
    );
    if (!confirmed) return;
    try {
      setDeleting(true);
      await confirmNodeManualDeletion(id);
      toast.success('Node removed');
      navigate('/nodes');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to remove node');
      setDeleting(false);
    }
  };

  const handleRetryEvents = () => {
    if (!id) return;
    setEventsError(null);
    void listNodeEvents(id, 50)
      .then((data) => {
        setEvents(data.events || []);
      })
      .catch((err) => {
        setEventsError(err instanceof Error ? err.message : 'Failed to load events');
      });
  };

  const handleStopWorkspace = async (workspaceId: string) => {
    try {
      setWorkspaces((ws) =>
        ws.map((w) => (w.id === workspaceId ? { ...w, status: 'stopping' as const } : w))
      );
      const result = await stopWorkspace(workspaceId);
      if (isStopKeptChatSleeping(result)) {
        // On a person's own machine Stop saves the chat as sleeping and starts ending the
        // workspace. Show it as sleeping until the list drops it, so a refresh that lands before
        // the deletion cannot bring it back as running.
        setWorkspaces((ws) =>
          ws.map((w) => (w.id === workspaceId ? { ...w, status: 'sleeping' } : w))
        );
        toast.success('Chat saved. It sleeps until you send it a message.');
        void loadNode();
        return;
      }
      toast.success('Workspace stopping');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to stop workspace');
      void loadNode();
    }
  };

  const handleRestartWorkspace = async (workspaceId: string) => {
    try {
      setWorkspaces((ws) =>
        ws.map((w) => (w.id === workspaceId ? { ...w, status: 'creating' as const } : w))
      );
      await restartWorkspace(workspaceId);
      toast.success('Workspace restarting');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to restart workspace');
      void loadNode();
    }
  };

  const handleDeleteWorkspace = async (workspaceId: string) => {
    const ws = workspaces.find((w) => w.id === workspaceId);
    const confirmed = window.confirm(
      `Delete workspace "${ws?.displayName || ws?.name || workspaceId}"? This cannot be undone.`
    );
    if (!confirmed) return;

    try {
      await deleteWorkspace(workspaceId);
      setWorkspaces((prev) => prev.filter((w) => w.id !== workspaceId));
      toast.success('Workspace deleted');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete workspace');
    }
  };

  return (
    <PageLayout title={isOwnMachine ? 'Your machine' : 'Node'} maxWidth="xl">
      {/* Breadcrumb navigation */}
      <nav
        className="flex flex-wrap items-center gap-2 mb-4 text-fg-muted"
        style={{ fontSize: 'var(--sam-type-secondary-size)' }}
      >
        <button
          onClick={() => navigate('/dashboard')}
          className="bg-transparent border-none text-accent cursor-pointer p-0"
          style={{ fontSize: 'inherit' }}
        >
          Dashboard
        </button>
        <span>/</span>
        <button
          onClick={() => navigate('/nodes')}
          className="bg-transparent border-none text-accent cursor-pointer p-0"
          style={{ fontSize: 'inherit' }}
        >
          Nodes
        </button>
        <span>/</span>
        {/* Node names are generated IDs with no break points; let them wrap anywhere. */}
        <span className="text-fg-primary min-w-0 [overflow-wrap:anywhere]">
          {node?.name || 'Loading...'}
        </span>
      </nav>

      {/* SAM cannot power off a person's own machine, and never deletes the computer itself. */}
      {node && isOwnMachine && <OwnMachineActions node={node} onChanged={() => void loadNode()} />}

      {/* Action buttons */}
      {!isOwnMachine && (
        <div className="flex items-center gap-3 mb-6 flex-wrap">
          <Button
            variant="secondary"
            onClick={handleStop}
            disabled={stopping || deleting || !node || node.status === 'stopped'}
          >
            {stopping ? 'Stopping...' : 'Stop Node'}
          </Button>
          <Button variant="danger" onClick={handleDelete} disabled={stopping || deleting || !node}>
            {deleting ? 'Deleting...' : isDeploymentNode ? 'Delete Node Only' : 'Delete Node'}
          </Button>
          {canConfirmManualDeletion && (
            <Button
              variant="ghost"
              onClick={() => void handleConfirmManualDeletion()}
              disabled={stopping || deleting}
            >
              I already deleted this server
            </Button>
          )}
        </div>
      )}

      {error && (
        <div className="mb-4">
          <Alert variant="error" onDismiss={() => setError(null)}>
            {error}
          </Alert>
        </div>
      )}

      {loading && !node ? (
        <div className="flex flex-col gap-6">
          <div
            aria-hidden="true"
            className="border border-border-default rounded-lg p-6 bg-surface grid gap-4"
          >
            <div className="flex justify-between items-center">
              <Skeleton width="40%" height="1.25rem" />
              <div className="flex gap-2">
                <Skeleton width="60px" height="1.25rem" borderRadius="9999px" />
                <Skeleton width="60px" height="1.25rem" borderRadius="9999px" />
              </div>
            </div>
            <div
              className="border-t border-border-default pt-4 grid gap-4"
              style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))' }}
            >
              {Array.from({ length: 5 }, (_, i) => (
                <div key={i}>
                  <Skeleton
                    width="50%"
                    height="0.75rem"
                    style={{ marginBottom: 'var(--sam-space-1)' }}
                  />
                  <Skeleton width="70%" height="0.875rem" />
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : !node ? (
        <Alert variant="error">Node not found</Alert>
      ) : (
        <div className="flex flex-col gap-6">
          {isDeploymentNode && (
            <div className="glass-surface rounded-md p-4 flex items-start gap-3">
              <div className="w-9 h-9 rounded-sm bg-accent-tint flex items-center justify-center shrink-0">
                <Rocket size={18} className="text-accent" />
              </div>
              <div className="min-w-0">
                <h2 className="m-0 text-sm font-semibold text-fg-primary">Deployment node</h2>
                <p className="m-0 mt-1 text-sm text-fg-muted">
                  This node runs {deploymentEnvironments.length || 'one or more'} project deployment
                  environment{deploymentEnvironments.length === 1 ? '' : 's'}. Logs and system
                  health are available here; environment policy, DNS cleanup, volume teardown, and
                  release management are on the project Deployments page.
                </p>
                <p className="m-0 mt-1 text-sm text-fg-muted">
                  {deploymentEnvironments.length > 0
                    ? `Hosted environments: ${deploymentEnvironments.map((env) => env.name).join(', ')}. `
                    : ''}
                  Deleting the node directly affects every hosted environment; use{' '}
                  <strong>Destroy</strong> on the Deployments page for per-environment teardown.
                </p>
              </div>
            </div>
          )}

          <NodeOverviewSection node={node} systemInfo={systemInfo} catalogs={catalogs} />

          {isOwnMachine && (
            <MachineTools
              node={node}
              openChats={
                workspaces.filter((ws) => OPEN_WORKSPACE_STATUSES.includes(ws.status)).length
              }
            />
          )}

          {node.status === 'running' && (
            <>
              <SystemResourcesSection
                systemInfo={systemInfo}
                fallbackMetrics={node.lastMetrics}
                loading={sysInfoLoading}
              />
              {showDocker && <DockerSection docker={systemInfo?.docker} loading={sysInfoLoading} />}
              <SoftwareSection
                software={systemInfo?.software}
                agent={systemInfo?.agent}
                loading={sysInfoLoading}
              />
            </>
          )}

          {/* Own machines do not expose their host logs to SAM. */}
          {!isOwnMachine && <LogsSection nodeId={id} nodeStatus={node.status} />}

          {!isDeploymentNode && (
            <NodeWorkspacesSection
              workspaces={workspaces}
              onStop={handleStopWorkspace}
              onRestart={handleRestartWorkspace}
              onDelete={handleDeleteWorkspace}
            />
          )}

          <NodeEventsSection
            events={events}
            error={eventsError}
            onRetry={handleRetryEvents}
            nodeStatus={node.status}
            nodeId={node.id}
          />
        </div>
      )}
    </PageLayout>
  );
}
