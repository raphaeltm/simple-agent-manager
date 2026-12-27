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
 * - refused, and this installation has never created a tunnel: this node uses the deprecated
 *   public-IP transport, which is what every installation that set nothing ran before tunnels
 *   became the default. The fallback is recorded for the owner (a warning in the admin error log
 *   naming the permission), never silent;
 * - refused, and this installation has created a tunnel before (or that cannot be read): the
 *   attempt fails with an error naming the permission, as an explicit `cloudflare-tunnel` would,
 *   and the owner sees it in the admin error log. An installation that relied on tunnels is never
 *   moved to public addresses behind its back, whether or not it ever set the variable by hand;
 * - inconclusive (timeout, 5xx, rate limit, unexpected answer): the attempt fails with that error.
 *   An unknown answer neither grants tunnels nor downgrades a VM to a public address.
 *
 * Condition: "this installation's token cannot create tunnels". Signal: Cloudflare's answer to a
 * Write-only request (`probeTunnelWritePermission`), asked with the same token at the moment of
 * use, so no deploy-time snapshot can go stale. They diverge when the token lacks Zone → DNS →
 * Edit (the probe passes, but public-IP mode needs that permission too, so nothing is lost) and
 * when the tunnel quota is exhausted (the probe passes and creation fails with its own error).
 *
 * Fallback condition: "this token never could create tunnels, so a refusal is not a lost
 * permission". Signal: no tunnel this installation created is on record (`readTunnelHistory`):
 * no tunnel ownership journal row with a Cloudflare tunnel id, and no node row with one. The
 * journal is the authority because nothing deletes its rows and it has no foreign key to `nodes`
 * (migration 0230), so it survives the owner's Delete, which removes node rows outright
 * (`removeManagedNodeRecords`). `nodes.tunnel_id` (migration 0097) is read too, for own machines
 * enrolled before the journal existed. Own machines count: their tunnels are created with the
 * same token, so a refusal after one is a lost permission too. They diverge in two ways. An
 * installation that tried tunnels once and went back by deleting the setting rather than setting
 * `vm-public-dns` now fails loudly, and the error says how to choose public IPs. And a journal
 * row whose tunnel id was never recorded (the create response was lost and the attempt was then
 * abandoned, so cleanup deleted the tunnel by name) does not count; such an installation never
 * ran a VM on that tunnel, so falling back is still what it ran before.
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

/** Whether this installation has created a Cloudflare tunnel before: 'unknown' if unreadable. */
export type TunnelHistory = 'created' | 'none' | 'unknown';

/**
 * Reads whether this installation's token has created a tunnel before. Both tables are read so an
 * own machine's tunnel recorded on its node row before the journal existed still counts. Only an
 * explicit 0 from the database is 'none'; anything unexpected is 'unknown', which the caller
 * treats like 'created' and fails closed. Neither column is indexed: this runs only on a refusal.
 */
export async function readTunnelHistory(env: Env, nodeId: string): Promise<TunnelHistory> {
  try {
    const row = await env.DATABASE.prepare(
      `SELECT
         EXISTS (SELECT 1 FROM node_cloudflare_tunnels WHERE tunnel_id IS NOT NULL)
         OR EXISTS (SELECT 1 FROM nodes WHERE tunnel_id IS NOT NULL) AS found`
    ).first<{ found: unknown }>();
    const found = row?.found;
    const answer =
      typeof found === 'number' || typeof found === 'bigint' || typeof found === 'string'
        ? String(found)
        : null;
    if (answer === '1') return 'created';
    if (answer === '0') return 'none';
    log.error('node_provisioning.tunnel_history_unexpected_answer', {
      nodeId,
      answer: row === null ? 'no row' : typeof found,
    });
    return 'unknown';
  } catch (error) {
    log.error('node_provisioning.tunnel_history_lookup_failed', {
      nodeId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'unknown';
  }
}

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

  const fields = {
    nodeId: node.id,
    nodeRole: node.nodeRole ?? 'workspace',
    permission: TUNNEL_TOKEN_PERMISSION,
    status: probe.error.status ?? null,
    codes: probe.error.codes.join(','),
  };
  // Read only on a refusal, so the ordinary path costs nothing extra.
  const history = await readTunnelHistory(env, node.id);
  if (history !== 'none') {
    const reason =
      history === 'created'
        ? 'this installation has created Cloudflare tunnels before'
        : 'SAM could not read whether this installation has used Cloudflare tunnels';
    const refusal =
      `VM ${node.id} not created: ${reason}, and its token cannot create tunnels ` +
      `(HTTP ${fields.status ?? '?'}, codes ${fields.codes}). ` +
      `Add ${TUNNEL_TOKEN_PERMISSION}, or set VM_AGENT_TRANSPORT=vm-public-dns explicitly.`;
    const event = 'node_provisioning.tunnel_permission_lost';
    log.warn(event, { ...fields, history });
    // provisionNode's failure handler also records the thrown text as a generic provisioning
    // failure. This row is kept for its structured event and history, so lost-permission refusals
    // can be counted apart from every other provisioning failure (.claude/rules/74).
    await persistError(
      env.OBSERVABILITY_DATABASE,
      {
        source: 'api',
        level: 'error',
        message: refusal,
        context: { event, ...fields, history },
        userId: node.userId,
        nodeId: node.id,
      },
      env
    );
    throw new Error(refusal);
  }

  const message =
    `New VM ${node.id} uses the deprecated public-IP transport because the installation's ` +
    `Cloudflare API token cannot create tunnels. Add ${TUNNEL_TOKEN_PERMISSION} to that token; ` +
    'new VMs get tunnels from then on, with no redeploy. A GitHub Actions deployment can instead ' +
    'set VM_AGENT_TRANSPORT=vm-public-dns to choose public-IP transport explicitly.';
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
