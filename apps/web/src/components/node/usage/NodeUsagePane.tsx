import type {
  NodeResponse,
  NodeStatus,
  NodeWorkspaceResourceUsage,
} from '@simple-agent-manager/shared';
import {
  Chip,
  type ChipTone,
  DropdownMenu,
  type DropdownMenuItem,
  Pane,
} from '@simple-agent-manager/ui';
import { ChevronRight, Rocket, Server } from 'lucide-react';
import { memo, useMemo } from 'react';
import { Link } from 'react-router';

import { machineStatus } from '../../../lib/own-machine';
import { HardwareDetails } from '../../hardware/HardwareDetails';
import { CPU_COLOR, MEMORY_COLOR, MirrorChart, Swatch } from './MirrorChart';
import {
  formatAge,
  formatGb,
  formatVcpu,
  formatVcpuBare,
  liveMemoryByWorkspace,
  machineSpec,
  sessionNow,
  specLine,
  sumSeries,
} from './node-resource-model';
import { NodeSessionRow } from './NodeSessionRow';

const MB = 1024 * 1024;

export interface UsageWindow {
  windowStart: number;
  windowEnd: number;
  bucketMs: number;
}

const STATUS_CHIP: Record<NodeStatus, { label: string; tone: ChipTone; dot?: boolean }> = {
  running: { label: 'Running', tone: 'success', dot: true },
  pending: { label: 'Pending', tone: 'info', dot: true },
  creating: { label: 'Starting', tone: 'info', dot: true },
  recovery: { label: 'Recovering', tone: 'info', dot: true },
  sleeping: { label: 'Sleeping', tone: 'muted' },
  stopping: { label: 'Stopping', tone: 'muted' },
  stopped: { label: 'Stopped', tone: 'muted' },
  destroying: { label: 'Deleting', tone: 'muted', dot: true },
  deleting: { label: 'Deleting', tone: 'muted', dot: true },
  deleted: { label: 'Deleted', tone: 'muted' },
  error: { label: 'Error', tone: 'danger' },
};

function nodeActions(
  node: NodeResponse,
  handlers: { onStop: (id: string) => void; onDelete: (id: string) => void }
): DropdownMenuItem[] {
  const items: DropdownMenuItem[] = [];
  // SAM cannot power off a person's own machine.
  if (node.status === 'running' && node.nodeClass !== 'user-owned') {
    items.push({ id: 'stop', label: 'Stop', onClick: () => handlers.onStop(node.id) });
  }
  const own = node.nodeClass === 'user-owned';
  items.push({
    id: 'delete',
    label: own ? 'Remove' : 'Delete',
    variant: 'danger',
    onClick: () => handlers.onDelete(node.id),
    // One that never finished joining has to be removable too: SAM starts nothing on it.
    disabled: (node.status === 'creating' && !own) || node.status === 'stopping',
    disabledReason: 'Cannot delete while node is transitioning',
  });
  return items;
}

function emptyNote(node: NodeResponse): string {
  switch (node.status) {
    case 'pending':
    case 'creating':
      return 'Starting up. New sessions can run here once it is ready.';
    case 'stopping':
    case 'stopped':
      return 'Stopped. Nothing runs here.';
    case 'error':
      return 'Nothing running.';
    default:
      if (node.nodeClass === 'user-owned') return 'Nothing running.';
      return 'Nothing running. SAM keeps an idle machine warm for a while so the next session starts fast.';
  }
}

/**
 * What the machine's sessions use now, of what it has. It says when a session is missing from the
 * total, and never shows 0 for a machine that has not reported anything.
 */
function NowTotal({
  label,
  used,
  capacity,
  unknown,
  sessions,
}: {
  label: string;
  used: string;
  capacity: string | null;
  /** Sessions with no reading yet, out of `sessions`. */
  unknown: number;
  sessions: number;
}) {
  if (sessions > 0 && unknown === sessions) {
    return (
      <span>
        {label}: <span className="text-fg-muted">no reading yet</span>
      </span>
    );
  }
  const missing = `No reading yet for ${unknown} session${unknown === 1 ? '' : 's'}`;
  return (
    <>
      <span>
        {label} {used}
      </span>
      {(capacity || unknown > 0) && (
        <span className="text-fg-muted">
          {capacity && `of ${capacity}`}
          {unknown > 0 && (
            <span title={missing}>
              {' · partial'}
              <span className="sr-only">: {missing}</span>
            </span>
          )}
        </span>
      )}
    </>
  );
}

export interface NodeUsagePaneProps {
  node: NodeResponse;
  /** Sessions on this node; undefined while the usage request has not answered. */
  sessions: NodeWorkspaceResourceUsage[] | undefined;
  usageWindow: UsageWindow | null;
  clock: number;
  /** For a person's own machine: which chats it takes. */
  machineUse?: string;
  onStop: (id: string) => void;
  onDelete: (id: string) => void;
}

/** "last heard from 3h ago", for an own machine that does not answer now. */
function lastHeardFrom(node: NodeResponse, clock: number): string | null {
  const at = Date.parse(node.lastHeartbeatAt ?? '');
  if (Number.isNaN(at)) return null;
  const age = formatAge(at, clock);
  return `last heard from ${age === 'just now' ? age : `${age} ago`}`;
}

export const NodeUsagePane = memo(function NodeUsagePane({
  node,
  sessions,
  usageWindow,
  clock,
  machineUse,
  onStop,
  onDelete,
}: NodeUsagePaneProps) {
  const spec = machineSpec(node);
  const own = node.nodeClass === 'user-owned';
  const ownStatus = own ? machineStatus(node) : null;
  const status = ownStatus ?? STATUS_CHIP[node.status] ?? STATUS_CHIP.running;
  const isDeployment = node.nodeRole === 'deployment';
  const live = useMemo(() => liveMemoryByWorkspace(node, clock), [node, clock]);
  const rows = useMemo(
    () =>
      (sessions ?? []).map((usage) => ({
        usage,
        live: live.get(usage.workspaceId),
        now: sessionNow(usage, live.get(usage.workspaceId)),
      })),
    [sessions, live]
  );

  // Machine totals: capacity from the hardware, set aside from reservations, "now" from
  // live memory where the heartbeat has it and the newest history minute otherwise. Only
  // sessions that still hold their reservation count: a stopped or evicted workspace keeps its
  // stored reservation but no longer has the room. The chart's history keeps every session.
  const active = rows.filter((r) => r.usage.holdsReservation);
  const exclusive = active.some((r) => r.usage.reservation?.exclusiveNode);
  const memoryCapacity = spec.memoryMb ? spec.memoryMb * MB : null;
  const cpuCapacity = spec.vcpu ? spec.vcpu * 1000 : null;
  const reservedMemory = active.reduce((t, r) => t + (r.now.reservedMemoryBytes ?? 0), 0);
  const reservedCpu = active.reduce((t, r) => t + (r.now.reservedCpuMillis ?? 0), 0);
  const memoryNow = active.reduce((t, r) => t + (r.now.memoryBytes ?? 0), 0);
  const cpuNow = active.reduce((t, r) => t + (r.now.cpuMillis ?? 0), 0);
  // Sessions with no reading yet; their share is missing from the totals, which say so.
  const memoryUnknown = active.filter((r) => r.now.memoryBytes == null).length;
  const cpuUnknown = active.filter((r) => r.now.cpuMillis == null).length;
  // Recomputed only when new history arrives, not on every poll or clock tick.
  const total = useMemo(() => sumSeries((sessions ?? []).map((usage) => usage.series)), [sessions]);
  // The dot is live memory only when every counted session has a live reading.
  const liveTotal =
    active.length > 0 && active.every((r) => r.live !== undefined) ? memoryNow : null;
  const memoryMax =
    memoryCapacity ??
    Math.max(reservedMemory, memoryNow, ...total.memoryBytes.map((v) => v ?? 0)) * 1.1;
  const cpuMax = cpuCapacity ?? Math.max(reservedCpu, ...total.cpuMillis.map((v) => v ?? 0)) * 1.1;
  const memorySetAside = exclusive && memoryCapacity ? memoryCapacity : reservedMemory;
  const cpuSetAside = exclusive && cpuCapacity ? cpuCapacity : reservedCpu;

  return (
    <Pane
      as="article"
      aria-label={`${spec.title}, ${spec.location}`}
      className="flex min-w-0 flex-col gap-3 p-4"
    >
      <div className="flex min-w-0 items-start gap-3">
        <span className="sam-raised mt-0.5 hidden h-9 w-9 shrink-0 place-items-center rounded-[var(--sam-radius-control)] md:grid">
          {isDeployment ? (
            <Rocket size={18} strokeWidth={1.75} className="text-fg-muted" aria-hidden="true" />
          ) : (
            <Server size={18} strokeWidth={1.75} className="text-fg-muted" aria-hidden="true" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h2
              className="m-0 min-w-0 truncate text-[15px] font-semibold text-fg-primary"
              title={spec.title}
            >
              {spec.title}
            </h2>
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              <Chip tone={status.tone} size="sm" dot={status.dot}>
                {status.label}
              </Chip>
              {!own &&
                node.status === 'running' &&
                node.healthStatus &&
                node.healthStatus !== 'healthy' && (
                  <Chip tone={node.healthStatus === 'unhealthy' ? 'danger' : 'muted'} size="sm">
                    {node.healthStatus === 'unhealthy' ? 'Unhealthy' : 'No heartbeat'}
                  </Chip>
                )}
              {/* The shared trigger is 32px; on a phone it grows to a 44px target here. The menu
                  itself is portaled to the body, so this selector only reaches the trigger. */}
              <span className="max-md:[&_button]:h-11 max-md:[&_button]:w-11">
                <DropdownMenu
                  items={nodeActions(node, { onStop, onDelete })}
                  aria-label={`Actions for ${spec.title}`}
                />
              </span>
            </span>
          </div>
          <p className="m-0 mt-0.5 text-[12.5px] text-fg-muted [overflow-wrap:anywhere]">
            {[
              spec.location,
              ownStatus?.label === 'Offline' ? lastHeardFrom(node, clock) : null,
              machineUse,
              specLine(spec),
              isDeployment ? 'Deployment' : null,
            ]
              .filter(Boolean)
              .join(' · ')}
            {node.providerInstancePriceDisplay ? ` · ${node.providerInstancePriceDisplay}` : ''}
          </p>
        </div>
      </div>

      {node.errorMessage && (
        <div className="rounded-[10px] bg-danger-tint p-2">
          <span className="text-[12px] text-danger [overflow-wrap:anywhere]">
            {node.errorMessage}
          </span>
        </div>
      )}

      {isDeployment ? (
        <div className="flex flex-col gap-1 text-[12.5px]">
          {(node.deploymentEnvironments ?? []).length > 0 ? (
            (node.deploymentEnvironments ?? []).map((env) => (
              <span key={env.id} className="truncate text-fg-primary">
                {env.name}
              </span>
            ))
          ) : (
            <span className="text-fg-muted">No deployment environments</span>
          )}
          <span className="text-fg-muted">Managed from the project deployment environment.</span>
        </div>
      ) : sessions === undefined ? null : rows.length === 0 ? (
        <p className="m-0 text-[13px] text-fg-muted">{emptyNote(node)}</p>
      ) : (
        <>
          {usageWindow && (total.start.length > 0 || reservedMemory > 0 || reservedCpu > 0) && (
            <div className="flex flex-col gap-1.5" data-testid="machine-chart">
              <div className="flex items-center justify-between gap-2 font-mono text-[10.5px]">
                <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-fg-primary [&>span]:whitespace-nowrap">
                  <Swatch color={MEMORY_COLOR} />
                  <NowTotal
                    label="memory"
                    used={formatGb(memoryNow)}
                    capacity={memoryCapacity ? formatGb(memoryCapacity) : null}
                    unknown={memoryUnknown}
                    sessions={active.length}
                  />
                </span>
                <span className="shrink-0 text-fg-muted">set aside {formatGb(memorySetAside)}</span>
              </div>
              <div className="sam-well overflow-hidden rounded-[12px]">
                <MirrorChart
                  series={total}
                  windowStart={usageWindow.windowStart}
                  windowEnd={usageWindow.windowEnd}
                  bucketMs={usageWindow.bucketMs}
                  memoryMax={memoryMax}
                  cpuMax={cpuMax}
                  memoryReserved={memorySetAside || null}
                  cpuReserved={cpuSetAside || null}
                  liveMemory={liveTotal}
                  className="h-[120px] md:h-[150px]"
                />
              </div>
              <div className="flex items-center justify-between gap-2 font-mono text-[10.5px]">
                <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-fg-primary [&>span]:whitespace-nowrap">
                  <Swatch color={CPU_COLOR} />
                  <NowTotal
                    label="cpu"
                    used={formatVcpuBare(cpuNow)}
                    capacity={cpuCapacity ? formatVcpu(cpuCapacity) : null}
                    unknown={cpuUnknown}
                    sessions={active.length}
                  />
                </span>
                <span className="shrink-0 text-fg-muted">set aside {formatVcpu(cpuSetAside)}</span>
              </div>
            </div>
          )}
          <ul className="m-0 flex list-none flex-col divide-y divide-[var(--sam-hairline)] p-0">
            {rows.map((r) => (
              <NodeSessionRow
                key={r.usage.workspaceId}
                usage={r.usage}
                liveMemory={r.live}
                windowStart={usageWindow?.windowStart ?? clock}
                windowEnd={usageWindow?.windowEnd ?? clock}
                bucketMs={usageWindow?.bucketMs ?? 60_000}
                clock={clock}
              />
            ))}
          </ul>
        </>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <details className="group min-w-0 text-[11.5px] text-fg-muted">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1 select-none hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-focus-ring [&::-webkit-details-marker]:hidden">
            <ChevronRight
              size={14}
              aria-hidden="true"
              className="transition-transform group-open:rotate-90 motion-reduce:transition-none"
            />
            Advanced
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            {rows.length > 0 && (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {rows.map((r) => (
                  <li key={r.usage.workspaceId} className="min-w-0 truncate">
                    <Link
                      to={`/workspaces/${r.usage.workspaceId}`}
                      className="text-fg-muted underline decoration-dotted underline-offset-2 hover:text-fg-primary"
                    >
                      Workspace {r.usage.workspaceId.slice(-6).toLowerCase()}
                    </Link>{' '}
                    <span className="font-mono">{r.usage.workspaceId}</span>
                  </li>
                ))}
              </ul>
            )}
            <span className="[overflow-wrap:anywhere]">
              Node <span className="text-fg-primary">{node.name}</span> ·{' '}
              <span className="font-mono">{node.id}</span>
            </span>
            <HardwareDetails hardware={node} />
          </div>
        </details>
        <Link
          to={`/nodes/${node.id}`}
          className="inline-flex min-h-11 items-center gap-1 rounded-[var(--sam-radius-control)] px-2 text-[12.5px] text-fg-muted no-underline hover:text-fg-primary"
        >
          Details
          <ChevronRight size={14} aria-hidden="true" />
        </Link>
      </div>
    </Pane>
  );
});
