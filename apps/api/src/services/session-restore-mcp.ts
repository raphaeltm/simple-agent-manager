import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { getCredentialEncryptionKey } from '../lib/secrets';
import { buildInstantSamMcpEntry, buildSessionMcpServers } from './mcp-connection-resolution';
import { generateMcpToken, revokeMcpToken, storeMcpToken } from './mcp-token';
import type { SessionRuntimeContract } from './session-runtime-contract';

/** Credentials are refreshed at wake, never retained in the saved runtime contract. */
export async function prepareSessionRestoreMcp(
  env: Env,
  input: {
    userId: string;
    projectId: string;
    workspaceId: string;
    chatSessionId: string;
    agentSessionId: string;
    runtimeContract: SessionRuntimeContract | null;
    /** The woken runtime's credential generation (rotated by `persistRuntimeRecovering`). */
    callbackGeneration: string | null;
    /**
     * Deliver SAM's own entry as the token-less Instant internal address. The caller (the
     * container DO) MUST record the returned `token` to the container's Durable Object before the
     * agent session is created, so the outbound interception handler can attach it.
     */
    samToolsInternalAddress?: boolean;
  }
) {
  const contract = input.runtimeContract;
  if (contract?.taskContext && contract.taskContext.projectId !== input.projectId) {
    throw new Error('Session runtime contract project mismatch');
  }
  const token = generateMcpToken();
  const revoke = () => revokeMcpToken(env.KV, token);
  try {
    await storeMcpToken(
      env.KV,
      token,
      {
        taskId: contract?.taskContext?.taskId ?? '',
        contextType: contract?.promptKind ?? 'conversation',
        taskMode: contract?.taskContext?.taskMode ?? 'conversation',
        projectId: input.projectId,
        userId: input.userId,
        workspaceId: input.workspaceId,
        chatSessionId: input.chatSessionId,
        agentSessionId: input.agentSessionId,
        callbackGeneration: input.callbackGeneration,
        createdAt: new Date().toISOString(),
      },
      env
    );
    const samEntryOverride = input.samToolsInternalAddress
      ? buildInstantSamMcpEntry(input.agentSessionId)
      : undefined;
    const mcpServers = await buildSessionMcpServers(
      drizzle(env.DATABASE, { schema }),
      {
        baseDomain: env.BASE_DOMAIN,
        encryptionKey: getCredentialEncryptionKey(env),
        ...(samEntryOverride ? { samEntryOverride } : {}),
      },
      { userId: input.userId, projectId: input.projectId },
      token
    );
    // `token` is returned so the caller can record it to the container DO for the token-less
    // internal address; it must never be delivered to an Instant agent in the entry itself.
    return { mcpServers, revoke, token };
  } catch (error) {
    await revoke().catch(() => undefined);
    throw error;
  }
}
