import type { Context } from 'hono';

import type { Node } from '../db/schema';
import type { Env } from '../env';
import { findAccessibleNode, ownerNodeAccess } from '../services/node-diagnostics-access';
import { getUserId } from './auth';

/**
 * Validates that the authenticated user owns a node.
 * Returns null if node does not exist or is not owned by the user.
 */
export async function requireNodeOwnership(
  c: Context<{ Bindings: Env }>,
  nodeId: string
): Promise<Node | null> {
  return findAccessibleNode(c.env, nodeId, ownerNodeAccess(getUserId(c)));
}
