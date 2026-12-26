import type { NodeResponse, NodeSystemInfo, ProviderCatalog } from '@simple-agent-manager/shared';
import { PROVIDER_LABELS, VM_LOCATIONS } from '@simple-agent-manager/shared';
import { Chip, StatusBadge } from '@simple-agent-manager/ui';
import { useQuery } from '@tanstack/react-query';
import { Server } from 'lucide-react';
import type { FC } from 'react';

import { useQueryScope } from '../../hooks/useQueryScope';
import { formatFileSize } from '../../lib/file-utils';
import { machineStatus, machineUse } from '../../lib/own-machine';
import { machinesQueryOptions } from '../../lib/query-options';
import { HardwareDetails } from '../hardware/HardwareDetails';
import { Section } from './Section';
import { SectionHeader } from './SectionHeader';

interface NodeOverviewSectionProps {
  node: NodeResponse;
  systemInfo?: NodeSystemInfo | null;
  /** @deprecated Existing nodes display persisted hardware, never current catalog guesses. */
  catalogs?: ProviderCatalog[];
}

function formatTimestamp(iso: string | null): string {
  if (!iso) return 'N/A';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'N/A';
  return date.toLocaleString();
}

function formatRelativeTime(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export const NodeOverviewSection: FC<NodeOverviewSectionProps> = ({ node, systemInfo }) => {
  const own = node.nodeClass === 'user-owned';
  const ownStatus = own ? machineStatus(node) : null;
  const queryScope = useQueryScope();
  const { data: machines } = useQuery({
    ...machinesQueryOptions(queryScope),
    enabled: own && Boolean(queryScope),
  });
  const machine = machines?.machines.find((entry) => entry.nodeId === node.id);
  const providerName = node.cloudProvider
    ? (PROVIDER_LABELS[node.cloudProvider] ?? node.cloudProvider)
    : 'Unknown';
  const locationConfig = VM_LOCATIONS[node.vmLocation];
  const locationLabel = locationConfig
    ? `${locationConfig.name}, ${locationConfig.country}`
    : node.vmLocation;

  return (
    <Section>
      <SectionHeader
        icon={<Server size={20} color="var(--sam-color-info-fg)" />}
        iconBg="var(--sam-color-info-tint)"
        title={node.name}
        description={own ? 'Your own machine' : 'Node overview and configuration'}
      />

      <div className="flex gap-2 items-center mb-4">
        {ownStatus ? (
          <Chip tone={ownStatus.tone} size="sm" dot={ownStatus.dot}>
            {ownStatus.label}
          </Chip>
        ) : (
          <>
            <StatusBadge status={node.status} />
            <StatusBadge status={node.healthStatus || 'stale'} />
          </>
        )}
      </div>

      <div
        className="grid gap-4 border-t border-border-default pt-4"
        style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(180px, 100%), 1fr))' }}
      >
        <div>
          <div className="text-fg-muted mb-1" style={{ fontSize: 'var(--sam-type-caption-size)' }}>
            {own ? 'Used for' : 'Provider'}
          </div>
          <div
            className="text-fg-primary font-medium"
            style={{ fontSize: 'var(--sam-type-secondary-size)' }}
          >
            {own ? (machine ? machineUse(machine) : '…') : providerName}
          </div>
        </div>
        <HardwareDetails hardware={node} />
        {!own && (
          <div>
            <div
              className="text-fg-muted mb-1"
              style={{ fontSize: 'var(--sam-type-caption-size)' }}
            >
              Location
            </div>
            <div
              className="text-fg-primary font-medium"
              style={{ fontSize: 'var(--sam-type-secondary-size)' }}
            >
              {locationLabel}
            </div>
          </div>
        )}
        {node.ipAddress && (
          <div>
            <div
              className="text-fg-muted mb-1"
              style={{ fontSize: 'var(--sam-type-caption-size)' }}
            >
              IP Address
            </div>
            <div
              className="text-fg-primary font-medium font-mono"
              style={{ fontSize: 'var(--sam-type-secondary-size)' }}
            >
              {node.ipAddress}
            </div>
          </div>
        )}
        <div>
          <div className="text-fg-muted mb-1" style={{ fontSize: 'var(--sam-type-caption-size)' }}>
            {own ? 'Last heard from' : 'Last Heartbeat'}
          </div>
          <div
            className="text-fg-primary font-medium"
            style={{ fontSize: 'var(--sam-type-secondary-size)' }}
          >
            {node.lastHeartbeatAt ? (
              <>
                {formatRelativeTime(node.lastHeartbeatAt)}
                <span className="text-fg-muted ml-1" style={{ fontSize: '0.6875rem' }}>
                  ({formatTimestamp(node.lastHeartbeatAt)})
                </span>
              </>
            ) : own ? (
              'Not yet'
            ) : (
              'No heartbeat yet'
            )}
          </div>
        </div>
        {systemInfo?.uptime && (
          <div>
            <div
              className="text-fg-muted mb-1"
              style={{ fontSize: 'var(--sam-type-caption-size)' }}
            >
              Uptime
            </div>
            <div
              className="text-fg-primary font-medium"
              style={{ fontSize: 'var(--sam-type-secondary-size)' }}
            >
              {systemInfo.uptime.humanFormat}
            </div>
          </div>
        )}
        {own && node.lastMetrics?.keptChats !== undefined && (
          <div>
            <div
              className="text-fg-muted mb-1"
              style={{ fontSize: 'var(--sam-type-caption-size)' }}
            >
              Sleeping chats
            </div>
            <div
              className="text-fg-primary font-medium"
              style={{ fontSize: 'var(--sam-type-secondary-size)' }}
            >
              {node.lastMetrics.keptChats || 'None'}
              {node.lastMetrics.keptBytes
                ? ` · ${formatFileSize(node.lastMetrics.keptBytes)} on disk`
                : null}
            </div>
          </div>
        )}
        <div>
          <div className="text-fg-muted mb-1" style={{ fontSize: 'var(--sam-type-caption-size)' }}>
            {own ? 'Added' : 'Created'}
          </div>
          <div
            className="text-fg-primary font-medium"
            style={{ fontSize: 'var(--sam-type-secondary-size)' }}
          >
            {formatTimestamp(node.createdAt)}
          </div>
        </div>
      </div>

      {node.errorMessage && (
        <div
          className="mt-4 p-3 bg-danger-tint rounded-sm"
          style={{
            border: '1px solid rgba(248, 113, 113, 0.3)',
            fontSize: 'var(--sam-type-secondary-size)',
            color: 'var(--sam-color-danger)',
          }}
        >
          {node.errorMessage}
        </div>
      )}
    </Section>
  );
};
