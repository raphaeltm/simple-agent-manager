/**
 * Fresh Instant continuations: after a bounded snapshot failure, with the repository it saved or
 * with nothing, and after a restore that failed on its last attempt. Backups stay retained.
 */
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { buildSamBootstrapInstructions } from './agent-bootstrap-prompt';
import { persistFreshStartNotice } from './agent-session-acp-lifecycle';
import { loadFreshStartQueuedPrompt, supportsQueuedPromptStart } from './fresh-start-queued-prompt';
import { failedRestoreAgentInstructions } from './session-kept-save-messages';
import { keepSaveAfterFailedRestore, parseRestoredParts } from './session-kept-saves';
import type { SessionRuntimeContract } from './session-runtime-contract';
import { type SessionSleepFallbackRecord, sleptFallbackRecord } from './session-sleep-episode';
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

/** The bounded sleep fallback this exact runtime is waking from, or null. */
async function loadSleepFallback(
  env: Env,
  input: InstantFreshStartInput
): Promise<SessionSleepFallbackRecord | null> {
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
    !snapshot?.sleepingAt ||
    !Number.isFinite(Date.parse(snapshot.expiresAt)) ||
    Date.parse(snapshot.expiresAt) <= Date.now()
  )
    return null;
  return record;
}

function sleepFallbackStart(input: InstantFreshStartInput, record: SessionSleepFallbackRecord) {
  return freshStartBody(input, {
    deliveryId: 'sleep-fallback',
    initialPrompt: sessionRecoveryInitialPrompt(record),
  });
}

/** Before a restore: the start for a fallback that saved nothing, so there is nothing to restore. */
export async function instantTranscriptFallbackStart(
  env: Env,
  input: InstantFreshStartInput
): Promise<Record<string, unknown> | null> {
  const record = await loadSleepFallback(env, input);
  return record && !record.recoveryPoint ? sleepFallbackStart(input, record) : null;
}

/**
 * After a restore: the start for a fallback that saved the repository. Such a save has no agent
 * session to resume (`session-snapshot-restore-response.ts`), so the VM agent answers `degraded`
 * even though every saved file is back. Null when files are missing, which is a failed restore.
 */
export async function instantRecoveryPointStart(
  env: Env,
  input: InstantFreshStartInput,
  restoreResponse: unknown
): Promise<Record<string, unknown> | null> {
  const parts = parseRestoredParts(restoreResponse);
  if (!parts?.home || !parts.repository) return null;
  const record = await loadSleepFallback(env, input);
  return record?.recoveryPoint ? sleepFallbackStart(input, record) : null;
}

/**
 * An Instant fresh start that carries the person's queued message as its prompt when one waits
 * and this container's agent supports it (`services/fresh-start-queued-prompt.ts`). The wake runs
 * inside the delivery attempt for that message. The agent claims the message when it admits the
 * prompt; the attempt's own submit is refused until then and a duplicate after, so the message is
 * answered once.
 */
export async function instantStartWithQueuedPrompt(
  env: Env,
  input: InstantFreshStartInput,
  start: Record<string, unknown>,
  capabilities: unknown
): Promise<Record<string, unknown>> {
  if (!supportsQueuedPromptStart(capabilities)) return start;
  const queued = await loadFreshStartQueuedPrompt(
    env,
    input.projectId,
    input.chatSessionId,
    String(start.initialPrompt)
  );
  if (!queued) return start;
  return {
    ...start,
    deliveryId: queued.deliveryId,
    messageId: queued.messageId,
    queuedPrompt: true,
    initialPrompt: queued.prompt,
    injectedInstructions: [start.injectedInstructions, queued.recoveryInstructions]
      .filter(Boolean)
      .join('\n\n'),
  };
}
