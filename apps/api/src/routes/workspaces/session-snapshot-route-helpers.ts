/** Shared request helpers for the session snapshot callback routes. */
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type { Context } from 'hono';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { expectJsonRecord } from '../../lib/runtime-validation';
import { errors } from '../../middleware/error';
import {
  getSessionSnapshotConfig,
  type SessionSnapshotArtifact,
  type SessionSnapshotDegradation,
  type SessionSnapshotStatus,
} from '../../services/session-snapshots';
import type { WorkspaceDeletionCallbackKind } from '../../services/workspace-deletion-callback-signal';
import {
  assertWorkspaceCallbackResourceById,
  verifyWorkspaceCallbackAuth,
  WORKSPACE_CALLBACK_ACTIVE_STATUSES,
} from './_helpers';

export type SnapshotRouteContext = Context<{ Bindings: Env }>;

export const ARTIFACTS = new Set<SessionSnapshotArtifact>(['home', 'wip', 'manifest']);
export const COMPLETE_STATUSES = new Set<SessionSnapshotStatus>([
  'available',
  'degraded',
  'failed',
]);
export const DEGRADATIONS = new Set<SessionSnapshotDegradation>([
  'none',
  'home-skipped',
  'wip-skipped',
  'entries-skipped',
  'agent-context-skipped',
  'wip-only',
  'transcript-only',
]);
export const SHA256_HEX = /^[a-f0-9]{64}$/;
export const FULL_GIT_OBJECT_ID = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;

export async function readJsonBody(c: SnapshotRouteContext) {
  const raw = await c.req.raw.text();
  if (new TextEncoder().encode(raw).byteLength > getSessionSnapshotConfig(c.env).jsonBodyMaxBytes) {
    throw errors.badRequest('Snapshot request body is too large');
  }
  try {
    return expectJsonRecord(JSON.parse(raw), 'session snapshot request');
  } catch {
    throw errors.badRequest('Invalid JSON request body');
  }
}

export function stringField(
  body: Record<string, unknown>,
  key: string,
  required = true
): string | null {
  const value = body[key];
  if (typeof value !== 'string' || value.trim() === '') {
    if (required) throw errors.badRequest(`${key} is required`);
    return null;
  }
  return value.trim();
}

export function optionalStringField(body: Record<string, unknown>, key: string): string | null {
  if (!(key in body) || body[key] === null || body[key] === undefined) return null;
  return requiredStringField(body, key);
}

export function requiredStringField(body: Record<string, unknown>, key: string): string {
  const value = stringField(body, key, true);
  if (value === null) throw errors.badRequest(`${key} is required`);
  return value;
}

export function artifactFromParam(value: string | undefined): SessionSnapshotArtifact {
  if (!ARTIFACTS.has(value as SessionSnapshotArtifact)) {
    throw errors.badRequest('Unknown snapshot artifact');
  }
  return value as SessionSnapshotArtifact;
}

export function checksumHex(value: ArrayBuffer | undefined): string | null {
  if (!value) return null;
  return Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Read the body first and pass the token's generation, so that the check holds for what was sent. */
export async function requireWorkspace(
  c: SnapshotRouteContext,
  workspaceId: string,
  callback: WorkspaceDeletionCallbackKind = 'session_snapshot',
  callbackGeneration?: string | null
) {
  const db = drizzle(c.env.DATABASE, { schema });
  const rows = await db
    .select()
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);
  const workspace = rows[0];
  if (!workspace) {
    await assertWorkspaceCallbackResourceById(c.env, workspaceId, callback);
    throw errors.gone('Workspace is missing; callback resource is gone');
  }
  await assertWorkspaceCallbackResourceById(
    c.env,
    workspaceId,
    callback,
    WORKSPACE_CALLBACK_ACTIVE_STATUSES,
    callbackGeneration
  );
  return { db, workspace };
}

/** `readsJson`: the route has a JSON body. It is read here, before the workspace is looked up. */
export async function requireSnapshotArtifactTarget(c: SnapshotRouteContext, readsJson = false) {
  const workspaceId = c.req.param('id');
  if (!workspaceId) throw errors.badRequest('workspace id is required');
  const callbackGeneration = await verifyWorkspaceCallbackAuth(c, workspaceId);
  const artifact = artifactFromParam(c.req.param('artifact'));
  if (artifact === 'manifest') {
    throw errors.badRequest('Manifest is written by the complete endpoint');
  }
  const chatSessionId = c.req.query('chatSessionId')?.trim();
  if (!chatSessionId) throw errors.badRequest('chatSessionId is required');
  const generation = c.req.query('generation')?.trim();
  if (!generation) throw errors.badRequest('generation is required');
  const body = readsJson ? await readJsonBody(c) : {};
  const { db, workspace } = await requireWorkspace(
    c,
    workspaceId,
    'session_snapshot_artifact',
    callbackGeneration
  );
  if (!workspace.chatSessionId || workspace.chatSessionId !== chatSessionId) {
    throw errors.forbidden('Snapshot chat session does not match workspace');
  }
  return { artifact, body, chatSessionId, generation, db, workspace };
}
