/**
 * Fresh Instant continuations: after a bounded snapshot failure that saved nothing, and after a
 * restore that failed on its last attempt. Backups stay retained in both cases.
 */
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { buildSamBootstrapInstructions } from './agent-bootstrap-prompt';
import { persistFreshStartNotice } from './agent-session-acp-lifecycle';
import { failedRestoreAgentInstructions } from './session-kept-save-messages';
import { keepSaveAfterFailedRestore, parseRestoredParts } from './session-kept-saves';
import type { SessionRuntimeContract } from './session-runtime-contract';
import { sleptFallbackRecord } from './session-sleep-episode';
import {
  SESSION_RECOVERY_INITIAL_PROMPT,
  sessionRecoveryInitialPrompt,
} from './session-sleep-fallback-messages';

interface InstantFreshStartInput {
  workspaceId: string;
  nodeId: string;
  projectId: string;
  userId: string;
  chatSessionId: string;
  agentSessionId: string;
  startedAt: number;
  contract: SessionRuntimeContract | null;
  mcpServers: unknown;
}

/** The body for the VM agent's `/start`, for an agent that begins again from the transcript. */
function freshStartBody(
  input: InstantFreshStartInput,
  start: { deliveryId: string; initialPrompt: string; instructions?: string | null }
): Record<string, unknown> {
  const contract = input.contract;
  if (!contract) throw new Error('Transcript continuation runtime contract unavailable');
  return {
    ...contract,
    ...contract.taskContext,
    protocolVersion: 1,
    deliveryId: `${start.deliveryId}-${input.agentSessionId}-${input.startedAt}`,
    initialPrompt: start.initialPrompt,
    injectedInstructions: [
      buildSamBootstrapInstructions({
        contextType: contract.taskContext ? 'task' : 'conversation',
      }),
      start.instructions,
    ]
      .filter(Boolean)
      .join('\n\n'),
    mcpServers: input.mcpServers,
  };
}

/**
 * Continue an Instant chat whose restore failed on its last attempt. The save is kept and the chat
 * is told which files are missing before the agent starts, as on a VM
 * (`startSamAwareAgentSession`). Failing the chat instead would leave its save unreachable.
 */
export async function instantFailedRestoreStart(
  env: Env,
  input: InstantFreshStartInput,
  restoreResponse: unknown
): Promise<Record<string, unknown>> {
  const report = await keepSaveAfterFailedRestore(
    drizzle(env.DATABASE, { schema }),
    env,
    input,
    parseRestoredParts(restoreResponse)
  );
  const body = freshStartBody(input, {
    deliveryId: 'failed-restore',
    initialPrompt: SESSION_RECOVERY_INITIAL_PROMPT,
    instructions: failedRestoreAgentInstructions(report),
  });
  await persistFreshStartNotice(env, input, input.agentSessionId, {
    reason: 'degraded_restore',
    report,
  });
  return body;
}

export async function instantTranscriptFallbackStart(
  env: Env,
  input: InstantFreshStartInput
): Promise<Record<string, unknown> | null> {
  const snapshot = await drizzle(env.DATABASE, { schema })
    .select()
    .from(schema.sessionSnapshots)
    .where(
      and(
        eq(schema.sessionSnapshots.workspaceId, input.workspaceId),
        eq(schema.sessionSnapshots.nodeId, input.nodeId),
        eq(schema.sessionSnapshots.projectId, input.projectId),
        eq(schema.sessionSnapshots.userId, input.userId),
        eq(schema.sessionSnapshots.chatSessionId, input.chatSessionId),
        eq(schema.sessionSnapshots.agentSessionId, input.agentSessionId),
        eq(schema.sessionSnapshots.runtime, 'cf-container'),
        eq(schema.sessionSnapshots.sleepStatus, 'sleeping')
      )
    )
    .get();
  const record = snapshot ? sleptFallbackRecord(snapshot) : null;
  if (
    !record ||
    record.recoveryPoint ||
    !snapshot?.sleepingAt ||
    !Number.isFinite(Date.parse(snapshot.expiresAt)) ||
    Date.parse(snapshot.expiresAt) <= Date.now()
  )
    return null;
  return freshStartBody(input, {
    deliveryId: 'sleep-fallback',
    initialPrompt: sessionRecoveryInitialPrompt(record),
  });
}
