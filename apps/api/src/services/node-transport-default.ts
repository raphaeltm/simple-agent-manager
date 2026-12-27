/**
 * The default VM transport, and what keeps it from taking VM creation away from an installation
 * that is not ready for it (.claude/rules/71).
 *
 * Cloudflare Tunnel is the default for new managed VMs. Tunnels need the installation's
 * Cloudflare token to hold {@link TUNNEL_TOKEN_PERMISSION}, which hand-made fork tokens and older
 * installer tokens may lack. So when `VM_AGENT_TRANSPORT` is unset, provisioning asks Cloudflare
 * whether this Worker's own token may create tunnels before choosing:
 *
 * - granted: tunnel, as configured by default;
 * - refused: this node uses the deprecated public-IP transport, which is what every installation
 *   that set nothing ran before tunnels became the default. The fallback is recorded for the
 *   owner (a warning in the admin error log naming the permission), never silent;
 * - inconclusive (timeout, 5xx, rate limit, unexpected answer): the attempt fails with that error.
 *   An unknown answer neither grants tunnels nor downgrades a VM to a public address.
 *
 * Condition: "this installation's token cannot create tunnels". Signal: Cloudflare's answer to a
 * Write-only request (`probeTunnelWritePermission`), asked with the same token at the moment of
 * use, so no deploy-time snapshot can go stale. They diverge when the token lacks Zone → DNS →
 * Edit (the probe passes, but public-IP mode needs that permission too, so nothing is lost) and
 * when the tunnel quota is exhausted (the probe passes and creation fails with its own error).
 *
 * An explicit setting always wins and is never second-guessed: `cloudflare-tunnel` fails with an
 * error naming the permission rather than falling back, `vm-public-dns` keeps public-IP
 * transport, `reverse-tunnel` belongs to the self-host build, and an unknown value fails closed.
 */
import type { NodeTransport } from '@simple-agent-manager/shared';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { probeTunnelWritePermission, TUNNEL_TOKEN_PERMISSION } from './cloudflare-tunnel-api';
import {
  isDefaultManagedNodeTransport,
  type ManagedNodeTransportInput,
  resolveManagedNodeTransport,
} from './node-tunnel-config';
import { persistError } from './observability';

export interface NewManagedNode extends ManagedNodeTransportInput {
  id: string;
  userId: string;
}

/** The transport a NEW managed node incarnation is provisioned with. */
export async function resolveNewManagedNodeTransport(
  env: Env,
  node: NewManagedNode,
  signal?: AbortSignal
): Promise<NodeTransport | null> {
  const transport = resolveManagedNodeTransport(env, node);
  if (transport !== 'cloudflare-tunnel' || !isDefaultManagedNodeTransport(env)) return transport;

  const probe = await probeTunnelWritePermission(env, { signal });
  if (probe.verdict === 'granted') {
    // The decision is logged every time, so a deployment can show it runs the default (rule 70).
    log.info('node_provisioning.tunnel_default_granted', {
      nodeId: node.id,
      nodeRole: node.nodeRole ?? 'workspace',
      status: probe.status,
      codes: probe.codes.join(','),
    });
    return transport;
  }
  if (probe.verdict === 'inconclusive') {
    log.warn('node_provisioning.tunnel_permission_inconclusive', {
      nodeId: node.id,
      error: probe.error instanceof Error ? probe.error.message : String(probe.error),
    });
    // Not a ProviderError, so the TaskRunner fails the task permanently, as it does for an
    // explicit tunnel or a provider rate limit today. Retrying transient Cloudflare failures is
    // tracked in tasks/backlog/2026-12-27-transient-tunnel-api-errors-fail-tasks.md.
    throw probe.error;
  }

  const message =
    `New VM ${node.id} uses the deprecated public-IP transport because the installation's ` +
    `Cloudflare API token cannot create tunnels. Add ${TUNNEL_TOKEN_PERMISSION} to that token; ` +
    'new VMs get tunnels from then on, with no redeploy. A GitHub Actions deployment can instead ' +
    'set VM_AGENT_TRANSPORT=vm-public-dns to choose public-IP transport explicitly.';
  const fields = {
    nodeId: node.id,
    nodeRole: node.nodeRole ?? 'workspace',
    permission: TUNNEL_TOKEN_PERMISSION,
    status: probe.error.status ?? null,
    codes: probe.error.codes.join(','),
  };
  log.warn('node_provisioning.tunnel_permission_missing', fields);
  await persistError(
    env.OBSERVABILITY_DATABASE,
    {
      source: 'api',
      level: 'warn',
      message,
      context: { event: 'node_provisioning.tunnel_permission_missing', ...fields },
      userId: node.userId,
      nodeId: node.id,
    },
    env
  );
  return null;
}
