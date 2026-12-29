/**
 * Origin CA certificate issuance for VM nodes, a VM-agent callback (callback JWT auth). Mounted by
 * `nodeLifecycleRoutes`, so it shares the lifecycle routes' path and the session-auth skip in
 * `routes/nodes.ts`.
 */
import { isUserOwnedNodeClass } from '@simple-agent-manager/shared';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { errors } from '../middleware/error';
import {
  nodeStatusTerminatesCallbacks,
  verifyNodeCallbackAuth,
} from '../services/node-callback-auth';
import { issueNodeOriginCertificate } from '../services/origin-ca-certificates';
import { rejectTerminalNodeCallback } from './node-callback-terminal';

export const nodeOriginCaCertificateRoutes = new Hono<{ Bindings: Env }>();

/**
 * POST /:id/origin-ca-certificate — Sign a node-generated CSR with Cloudflare Origin CA.
 *
 * Cloud-init generates the private key locally and sends only the CSR here.
 * The returned certificate is paired with that node-local private key, so the
 * platform-wide Origin CA private key is never embedded in static user-data.
 */
nodeOriginCaCertificateRoutes.post('/:id/origin-ca-certificate', async (c) => {
  const nodeId = c.req.param('id');
  await verifyNodeCallbackAuth(c, nodeId);

  // Server-side ownership gate: NEVER hand a platform-wide `*.{BASE_DOMAIN}` wildcard Origin CA
  // cert to a user-owned (BYO) machine — a BYO owner holds a valid callback token for their own
  // node and could otherwise `curl` this endpoint to extract the platform wildcard cert+key.
  // Tunnel-transport nodes never need Origin CA at all (cloudflared terminates TLS at the edge).
  // This gate is independent of what the agent chooses to send. See security-critique #2, rule 28.
  const gateDb = drizzle(c.env.DATABASE, { schema });
  const nodeRow = await gateDb
    .select({
      nodeClass: schema.nodes.nodeClass,
      runtime: schema.nodes.runtime,
      status: schema.nodes.status,
      transport: schema.nodes.transport,
    })
    .from(schema.nodes)
    .where(eq(schema.nodes.id, nodeId))
    .get();
  if (!nodeRow || nodeStatusTerminatesCallbacks(nodeRow.status)) {
    rejectTerminalNodeCallback(nodeId, nodeRow?.status, 'origin_ca_certificate');
  }
  // Only VM nodes terminate TLS. An Instant (cf-container) node's Durable Object proxies plain
  // HTTP (standalone mode skips TLS setup), so it never needs the wildcard cert. Refuse it here
  // rather than trusting the agent not to ask (rule 51). Allow-list 'vm' so a future runtime
  // fails closed.
  if (nodeRow.runtime !== 'vm') {
    log.warn('node_origin_ca_certificate.denied_container_runtime', {
      nodeId,
      runtime: nodeRow.runtime,
      action: 'rejected',
    });
    throw errors.forbidden('Origin CA issuance is not available for Instant nodes');
  }
  if (
    isUserOwnedNodeClass(nodeRow.nodeClass) ||
    nodeRow.transport === 'cloudflare-tunnel' ||
    nodeRow.transport === 'reverse-tunnel'
  ) {
    log.warn('node_origin_ca_certificate.denied_user_owned', {
      nodeId,
      nodeClass: nodeRow.nodeClass,
      transport: nodeRow.transport,
      action: 'rejected',
    });
    throw errors.forbidden('Origin CA issuance is not available for user-owned nodes');
  }

  const csr = await c.req.text();
  try {
    const result = await issueNodeOriginCertificate(c.env, csr);
    log.info('node_origin_ca_certificate.issued', {
      nodeId,
      certificateId: result.certificateId,
      expiresOn: result.expiresOn,
      hostnames: result.hostnames,
      requestedValidity: result.requestedValidity,
    });
    return c.text(result.certificate, 200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Origin CA certificate issuance failed';
    log.error('node_origin_ca_certificate.failed', { nodeId, error: message });
    if (message.includes('CSR')) {
      throw errors.badRequest('Invalid Origin CA CSR');
    }
    throw errors.internal('Origin CA certificate issuance failed');
  }
});
