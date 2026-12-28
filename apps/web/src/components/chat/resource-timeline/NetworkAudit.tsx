import { Button, SearchField, SegmentedControl, Spinner } from '@simple-agent-manager/ui';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';

import { useQueryScope } from '../../../hooks/useQueryScope';
import { ApiClientError } from '../../../lib/api/client';
import {
  getProjectNetworkAudit,
  type ProjectNetworkAudit,
} from '../../../lib/api/resource-timeline';
import { projectChatPath, projectPath } from '../../../lib/project-routes';
import { projectQueryKeys } from '../../../lib/query-options/projects';
import { formatBytes, formatDayTime } from './format';

const DAY_MS = 24 * 60 * 60 * 1000;

interface AuditProps {
  projectId: string;
  sessionId: string;
  onClose: () => void;
}

type Destination = ProjectNetworkAudit['rows'][number];

function IncomingPreviews({ previews }: Readonly<Pick<ProjectNetworkAudit, 'previews'>>) {
  if (!previews?.length) return null;
  return (
    <details className="sam-well rounded-xl px-3 text-xs text-fg-muted">
      <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium text-fg-primary">
        Incoming preview requests
      </summary>
      <p>Source country for SAM web previews only. Direct connections are excluded.</p>
      <ul className="m-0 list-none divide-y divide-border-default p-0">
        {previews.map(({ source, port, requests, lastSeen }) => (
          <li key={`${source}:${port}`} className="flex flex-wrap justify-between gap-x-2 py-2">
            <span className="text-fg-primary">
              {source} · port {port} · {requests} {requests === 1 ? 'request' : 'requests'}
            </span>
            <span>Last {formatDayTime(lastSeen)}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function DestinationDetails({
  row,
  isNew,
  projectId,
  sessionId,
  onClose,
}: Readonly<AuditProps & { row: Destination; isNew: boolean }>) {
  return (
    <details className="group py-1">
      <summary className="flex min-h-14 cursor-pointer list-none items-center gap-2 rounded-lg py-2 focus-visible:outline-2 focus-visible:outline-focus-ring">
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-2">
            <span className="min-w-0 font-medium text-fg-primary [overflow-wrap:anywhere]">
              <bdi>{row.host.includes(':') ? `[${row.host}]` : row.host}</bdi>
              <span className="text-fg-muted">:{row.port}</span>
            </span>
            {isNew && <span className="sam-raised rounded-md px-1.5 py-0.5 text-xs">New</span>}
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums text-fg-muted">
            <span>{formatBytes(row.sentBytes)} sent</span>
            <span>{formatBytes(row.receivedBytes)} received</span>
            <span>
              {row.connections} {row.connections === 1 ? 'connection' : 'connections'}
            </span>
          </div>
        </div>
        <ChevronDown size={16} aria-hidden="true" className="shrink-0 group-open:rotate-180" />
      </summary>
      <div className="sam-well space-y-1 rounded-xl p-3 text-xs text-fg-muted">
        <p>First seen {formatDayTime(row.firstSeen)}</p>
        <p>Last seen {formatDayTime(row.lastSeen)}</p>
        {row.sessionIds.length > 0 && (
          <ul className="m-0 list-none p-0">
            {row.sessionIds.map((id) => (
              <li key={id}>
                <Link
                  to={projectChatPath(projectId, id)}
                  onClick={onClose}
                  className="inline-flex min-h-11 items-center gap-1 text-sm text-fg-primary underline underline-offset-4 [overflow-wrap:anywhere]"
                >
                  {id === sessionId ? 'This chat' : `Chat · ${id.slice(-8)}`}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

export default function NetworkAudit(props: Readonly<AuditProps>) {
  const { projectId, onClose } = props;
  const scope = useQueryScope();
  const [filter, setFilter] = useState<'all' | 'new'>('all');
  const [search, setSearch] = useState('');
  const query = useQuery({
    queryKey: [...projectQueryKeys.all(scope), 'network-audit', projectId],
    queryFn: async ({ signal }) => {
      try {
        return await getProjectNetworkAudit(projectId, signal);
      } catch (error) {
        // Replace cached rows when access changes. Otherwise a later transient
        // refresh error can bring the old rows back after permission was denied.
        if (error instanceof ApiClientError && [401, 403, 404].includes(error.status)) return null;
        throw error;
      }
    },
    enabled: Boolean(scope && projectId),
    gcTime: 0,
    retry: false,
  });
  const { data } = query;
  const denied = query.isSuccess && data === null;
  const loadFailure = data
    ? 'Refresh failed. Showing the previous results.'
    : 'Could not load destinations. Tap Refresh to retry.';
  const needle = search.trim().toLowerCase();
  const rows =
    data?.rows.filter((row) => `${row.host}:${row.port}`.toLowerCase().includes(needle)) ?? [];
  const isNew = (row: Destination) => row.firstSeen >= query.dataUpdatedAt - DAY_MS;
  const recent = rows.filter(isNew);
  const visible = filter === 'new' ? recent : rows;
  const windowLabel = data?.retentionDays === 1 ? '1 day' : `${data?.retentionDays} days`;
  return (
    <section className="space-y-3 text-sm text-fg-primary" aria-label="Project destinations">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="m-0 font-semibold">Network activity</h3>
          <p className="text-xs text-fg-muted">Project chats{data && ` · Last ${windowLabel}`}</p>
        </div>
        <Button
          size="sm"
          variant="secondary"
          className="min-h-11"
          disabled={query.isFetching || !scope}
          onClick={() => void query.refetch()}
        >
          <RefreshCw
            size={15}
            aria-hidden="true"
            className={query.isFetching ? 'animate-spin' : ''}
          />
          Refresh
        </Button>
      </div>
      {query.isPending && <Spinner size="sm" />}
      {(query.isError || denied) && (
        <p role="alert" className="text-danger-fg">
          {denied ? 'Project network history is unavailable to this account.' : loadFailure}
        </p>
      )}
      {data && (
        <>
          <IncomingPreviews previews={data.previews} />
          <h4 className="m-0 font-semibold">HTTPS destinations</h4>
          <details className="text-xs text-fg-muted">
            <summary className="min-h-11 cursor-pointer rounded-md focus-visible:outline-2 focus-visible:outline-focus-ring">
              Only HTTPS tunnels via SAM appear here. Tools with other proxy settings may be
              missing.
            </summary>
            <p className="sam-well rounded-lg p-2">{data.coverage}</p>
          </details>
          {data.truncated && (
            <p className="sam-well rounded-lg p-2 text-xs">
              Partial results. Some activity is missing, so a destination marked new may have
              appeared earlier.
            </p>
          )}
          {!data.enabled && (
            <div className="sam-well rounded-xl p-3">
              <p className="font-medium">Destination recording is off</p>
              <p className="mt-1 text-fg-muted">
                In Environment Variables, set{' '}
                <code className="[overflow-wrap:anywhere]">SAM_NETWORK_AUDIT</code> to{' '}
                <code>1</code> without marking it secret. Recording starts on each agent’s next
                launch. Past entries can remain for up to {windowLabel} after you turn recording
                off.
              </p>
              <Link
                to={`${projectPath(projectId)}/settings/runtime`}
                onClick={onClose}
                className="inline-flex min-h-11 items-center underline underline-offset-4"
              >
                Open runtime settings
              </Link>
            </div>
          )}
          {data.rows.length > 0 ? (
            <>
              <SearchField
                value={search}
                onValueChange={setSearch}
                size="lg"
                placeholder="Find a host or port"
              />
              <SegmentedControl<'all' | 'new'>
                label="Filter destinations"
                size="lg"
                className="[&_button]:min-h-11"
                value={filter}
                onChange={setFilter}
                options={[
                  { value: 'all', label: 'All', count: rows.length },
                  { value: 'new', label: 'New · 24h', count: recent.length },
                ]}
              />
              <p className="text-xs text-fg-muted">
                New means first seen here in the last 24 hours.
              </p>
              {visible.length === 0 && <output className="block">No matching destinations.</output>}
              <div className="divide-y divide-border-default">
                {visible.map((row) => (
                  <DestinationDetails
                    key={`${row.host}:${row.port}`}
                    {...props}
                    row={row}
                    isNew={isNew(row)}
                  />
                ))}
              </div>
            </>
          ) : (
            data.enabled && (
              <output className="block">
                No destinations recorded yet. Activity appears after a workspace uploads its
                samples.
              </output>
            )
          )}
        </>
      )}
    </section>
  );
}
