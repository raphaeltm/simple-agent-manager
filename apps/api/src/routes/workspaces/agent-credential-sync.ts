/**
 * POST /:id/agent-credential-sync — VM agent callback to sync refreshed credentials.
 * Called after a session ends when the agent used file-based credential injection
 * (e.g. codex-acp auth.json) and the credential may have been refreshed during the session.
 * The VM agent reads the updated auth file from the container and sends it here.
 * Uses workspace callback auth.
 *
 * The write target is the credential the workspace's run was seeded with
 * (`resolveRunAgentCredentialReferences`), not "the user's default": a run on a
 * project- or profile-pinned account must never overwrite the default account.
 */
import { isValidAgentType } from '@simple-agent-manager/shared';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import type * as v from 'valibot';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { RequestBodyTooLargeError } from '../../lib/bounded-request-body';
import { log } from '../../lib/logger';
import { parsePositiveInt } from '../../lib/route-helpers';
import {
  contentFreeIssues,
  readRequestJsonWithSchema,
  RuntimeValidationError,
} from '../../lib/runtime-validation';
import { getCredentialEncryptionKey } from '../../lib/secrets';
import { errors } from '../../middleware/error';
import { AgentCredentialSyncSchema } from '../../schemas';
import { decrypt, encrypt } from '../../services/encryption';
import {
  type CodexAuthIdentity,
  loadRunAgentCredential,
  parseCodexAuth,
  resolveRunAgentCredentialReferences,
  type RunAgentCredential,
  writeRotatedAgentCredential,
} from '../../services/run-agent-credential';
import { decodeJwtPayload } from '../../services/validation';
import {
  assertWorkspaceCallbackIdentityCurrent,
  assertWorkspaceCallbackResourceById,
  verifyWorkspaceCallbackAuth,
} from './_helpers';

const agentCredentialSyncRoutes = new Hono<{ Bindings: Env }>();

const VALID_CREDENTIAL_KINDS = new Set(['api-key', 'oauth-token']);
const DEFAULT_MAX_AGENT_CREDENTIAL_SYNC_BYTES = 64 * 1024;

interface SyncCandidate {
  credential: RunAgentCredential;
  plaintext: string;
}

type SyncSelection =
  | { ok: true; candidate: SyncCandidate }
  | {
      ok: false;
      reason:
        | 'credential_account_mismatch'
        | 'credential_account_unverified'
        | 'credential_ambiguous'
        | 'credential_invalid'
        | 'credential_stale';
    };

/**
 * Issue time (JWT `iat`, seconds) of a Codex auth file's access token, else its id token.
 * Decoded without verifying the signature: it only orders two generations of a credential
 * the authenticated workspace may already write, so a forged `iat` reaches nothing the
 * caller could not write anyway. It is an ordering hint, not proof of origin.
 */
function codexIssuedAt(identity: CodexAuthIdentity): number | null {
  for (const token of [identity.accessToken, identity.idToken]) {
    const iat = token ? decodeJwtPayload(token)?.iat : undefined;
    if (typeof iat === 'number' && Number.isFinite(iat)) return iat;
  }
  return null;
}

/**
 * Whether a synced Codex file is an older generation than the stored one.
 *
 * The VM agent is meant to sync auth.json on every session stop, changed or not
 * (today it never does: tasks/backlog/2026-11-08-vm-agent-credential-sync-on-stop-never-runs.md).
 * When another run has since rotated the shared credential through the refresh
 * proxy, this run's file still holds the refresh token OpenAI already consumed,
 * and writing it back would break the next refresh for every run of the
 * account. A different refresh token is accepted only when the synced tokens
 * were issued later than the stored ones (a direct refresh while the proxy is
 * switched off). Without that proof the stored rotation is kept.
 */
export function isStaleCodexSync(synced: CodexAuthIdentity, stored: CodexAuthIdentity): boolean {
  if (!stored.refreshToken || synced.refreshToken === stored.refreshToken) return false;
  const syncedAt = codexIssuedAt(synced);
  const storedAt = codexIssuedAt(stored);
  return syncedAt === null || storedAt === null || syncedAt <= storedAt;
}

/**
 * Pick which seeded credential the synced file belongs to.
 *
 * Codex: the synced auth.json must parse and carry a refresh token, and its
 * `tokens.account_id` identifies the account. A stored credential of another
 * account is never a target, and when a stored credential names its account
 * the synced file must name the same one. With several candidates the target
 * must be unique: two stored copies of the same account are ambiguous, because
 * the callback does not say which session wrote the file. The chosen target is
 * refused when the synced file is an older generation (`isStaleCodexSync`).
 */
export function selectSyncTarget(
  agentType: string,
  syncedCredential: string,
  candidates: SyncCandidate[]
): SyncSelection {
  const isCodex = agentType === 'openai-codex';
  if (!isCodex) {
    const [only] = candidates;
    return candidates.length === 1 && only
      ? { ok: true, candidate: only }
      : { ok: false, reason: 'credential_ambiguous' };
  }

  const synced = parseCodexAuth(syncedCredential)?.identity;
  if (!synced?.refreshToken) return { ok: false, reason: 'credential_invalid' };
  const accounts = candidates.map((candidate) => ({
    candidate,
    stored: parseCodexAuth(candidate.plaintext)?.identity,
  }));
  const accept = ({ candidate, stored }: (typeof accounts)[number]): SyncSelection =>
    stored && isStaleCodexSync(synced, stored)
      ? { ok: false, reason: 'credential_stale' }
      : { ok: true, candidate };

  if (accounts.length === 1) {
    const [only] = accounts as [(typeof accounts)[number]];
    const accountId = only.stored?.accountId;
    if (!accountId) return accept(only);
    if (!synced.accountId) return { ok: false, reason: 'credential_account_unverified' };
    return accountId === synced.accountId
      ? accept(only)
      : { ok: false, reason: 'credential_account_mismatch' };
  }

  if (!synced.accountId) return { ok: false, reason: 'credential_ambiguous' };
  const sameAccount = accounts.filter(({ stored }) => stored?.accountId === synced.accountId);
  const [match] = sameAccount;
  if (sameAccount.length === 1 && match) return accept(match);
  if (sameAccount.length > 1) return { ok: false, reason: 'credential_ambiguous' };
  return accounts.every(({ stored }) => stored?.accountId)
    ? { ok: false, reason: 'credential_account_mismatch' }
    : { ok: false, reason: 'credential_ambiguous' };
}

agentCredentialSyncRoutes.post('/:id/agent-credential-sync', async (c) => {
  const workspaceId = c.req.param('id');
  const callbackGeneration = await verifyWorkspaceCallbackAuth(c, workspaceId);

  // Byte limit enforced while reading, after auth (64KB default — auth.json
  // files are typically a few KB). A missing or false Content-Length cannot
  // make the route buffer more than the limit.
  const maxPayloadBytes = parsePositiveInt(
    c.env.MAX_AGENT_CREDENTIAL_SYNC_BYTES as string,
    DEFAULT_MAX_AGENT_CREDENTIAL_SYNC_BYTES
  );
  let body: v.InferOutput<typeof AgentCredentialSyncSchema>;
  try {
    body = await readRequestJsonWithSchema(
      AgentCredentialSyncSchema,
      c.req.raw,
      'agent-credential-sync',
      maxPayloadBytes
    );
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      throw errors.badRequest(`Payload exceeds ${maxPayloadBytes} byte limit`);
    }
    if (err instanceof RuntimeValidationError) {
      // Content-free: names the failing fields, never echoes the submitted secret.
      throw errors.badRequest(
        err.issues
          ? `Invalid credential sync request: ${contentFreeIssues(err.issues)}`
          : 'Request body must be valid JSON'
      );
    }
    throw err;
  }
  const agentType = body.agentType;
  const credentialKind = body.credentialKind;

  // Validate against known values. Use the shared catalog so new agents
  // are accepted automatically without a manual allowlist update.
  if (!agentType || !isValidAgentType(agentType)) {
    throw errors.badRequest('Invalid agentType');
  }
  if (!credentialKind || !VALID_CREDENTIAL_KINDS.has(credentialKind)) {
    throw errors.badRequest('Invalid credentialKind');
  }

  const db = drizzle(c.env.DATABASE, { schema });
  const encryptionKey = getCredentialEncryptionKey(c.env);
  // The generation is the request's own, so the write and the answer hold for that runtime only.
  const workspace = {
    ...(await assertWorkspaceCallbackResourceById(c.env, workspaceId, 'agent_credential_sync')),
    callbackGeneration,
  };
  const respond = async (payload: Record<string, unknown>) => {
    await assertWorkspaceCallbackIdentityCurrent(c.env, workspace, 'agent_credential_sync');
    return c.json(payload);
  };

  const references = await resolveRunAgentCredentialReferences(db, c.env.DATABASE, encryptionKey, {
    workspaceId,
    userId: workspace.userId,
    projectId: workspace.projectId,
    agentType,
  });

  // An inactive or deleted seeded credential is not replaced by another one
  // (rule 28): nothing is written and the next run re-resolves.
  const candidates: SyncCandidate[] = [];
  for (const reference of references) {
    const credential = await loadRunAgentCredential(c.env.DATABASE, {
      userId: workspace.userId,
      reference,
      agentType,
      credentialKind,
    });
    if (!credential?.isActive) continue;
    try {
      const plaintext = await decrypt(credential.encryptedToken, credential.iv, encryptionKey);
      candidates.push({ credential, plaintext });
    } catch {
      log.error('agent_credential_sync.credential_decrypt_failed', {
        workspaceId,
        agentType,
        credentialReference: reference,
      });
    }
  }
  if (candidates.length === 0) {
    return respond({ success: false, reason: 'credential_not_found' });
  }

  // Only update if the credential has actually changed.
  if (candidates.some((candidate) => candidate.plaintext === body.credential)) {
    return respond({ success: true, updated: false });
  }

  const selection = selectSyncTarget(agentType, body.credential, candidates);
  if (!selection.ok) {
    log.warn('agent_credential_sync.target_rejected', {
      workspaceId,
      agentType,
      reason: selection.reason,
      candidateCount: candidates.length,
    });
    return respond({ success: false, reason: selection.reason });
  }
  const target = selection.candidate.credential;

  // Re-encrypt with a fresh IV; compare-and-set on the ciphertext read above,
  // bound to the workspace callback identity in the same statement.
  const { ciphertext, iv } = await encrypt(body.credential, encryptionKey);
  const write = await writeRotatedAgentCredential(c.env.DATABASE, {
    userId: workspace.userId,
    agentType,
    credentialKind,
    target,
    next: { encryptedToken: ciphertext, iv },
    guard: {
      sql: `EXISTS (
          SELECT 1
            FROM workspaces w
            JOIN nodes n ON n.id = w.node_id
           WHERE w.id = ?
             AND w.user_id = ?
             AND w.project_id IS ?
             AND w.chat_session_id IS ?
             AND w.node_id IS ?
             AND w.callback_generation IS ?
             AND w.status = ?
             AND n.status = ?
        )`,
      binds: [
        workspace.workspaceId,
        workspace.userId,
        workspace.projectId,
        workspace.chatSessionId,
        workspace.nodeId,
        workspace.callbackGeneration,
        workspace.status,
        workspace.nodeStatus,
      ],
    },
  });
  if (!write.applied) {
    // `respond` throws 410 when the workspace callback identity moved; otherwise
    // the credential itself changed under us and is left alone.
    log.warn('agent_credential_sync.cas_lost', {
      workspaceId,
      agentType,
      credentialReference: target.reference,
    });
    return respond({ success: false, reason: 'credential_changed' });
  }

  log.info('agent_credential_sync.credential_updated', {
    workspaceId,
    agentType,
    credentialKind,
    credentialReference: target.reference,
    mirroredRows: write.mirroredRows,
  });
  return respond({ success: true, updated: true });
});

export { agentCredentialSyncRoutes };
