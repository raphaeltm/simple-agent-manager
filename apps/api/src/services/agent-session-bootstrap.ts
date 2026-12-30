import { and, eq } from 'drizzle-orm';
import { type drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { maybeJsonRecord } from '../lib/runtime-validation';
import { getCredentialEncryptionKey } from '../lib/secrets';
import { ulid } from '../lib/ulid';
import { buildSamBootstrapInstructions } from './agent-bootstrap-prompt';
import {
  createAcpSessionWithLogging,
  type FreshStart,
  persistFreshStartNotice,
  prepareAcpSessionForFreshStart,
  runMaybePhased,
  transitionAcpSessionToRunning,
} from './agent-session-acp-lifecycle';
import { resolveFreshStartQueuedPrompt } from './fresh-start-queued-prompt';
import { buildInstantSamMcpEntry, buildSessionMcpServers } from './mcp-connection-resolution';
import {
  generateMcpToken,
  type McpInstructionContextType,
  type McpTaskMode,
  revokeMcpToken,
  storeMcpToken,
} from './mcp-token';
import {
  type AgentSessionOverrides,
  createAgentSessionOnNode,
  type GuardedNodeAgentMutationOptions,
  restoreAgentSessionOnNode,
  startAgentSessionOnNode,
} from './node-agent';
import { failedRestoreAgentInstructions } from './session-kept-save-messages';
import { keepSaveAfterFailedRestore, parseRestoredParts } from './session-kept-saves';
import {
  loadSnapshotRuntimeContract,
  parseSessionRuntimeContract,
  resolveSessionRuntimeContract,
} from './session-runtime-contract';
import { TRANSCRIPT_ONLY_SLEEP_FALLBACK_REASON } from './session-snapshot-restore-response';

type Db = ReturnType<typeof drizzle<typeof schema>>;

export interface SamAwareAgentStartInput {
  nodeId: string;
  workspaceId: string;
  projectId: string;
  userId: string;
  chatSessionId?: string | null;
  agentSessionId?: string | null;
  label: string | null;
  agentType: string;
  agentProfileId?: string | null;
  skillId?: string | null;
  visibleInitialPrompt: string;
  /** Untrusted archived data; separate from the visible user prompt and permissions. */
  historicalContext?: string | null;
  /** Strictly load the saved harness snapshot instead of creating a fresh session. */
  restoreSnapshotChatSessionId?: string | null;
  promptKind: McpInstructionContextType;
  taskContext?: {
    /**
     * True only for the initial launch into a new Instant workspace, or into a person's own
     * machine with nothing but SAM's clone (`ownMachineFreshLaunch`); never a restore.
     */
    freshWorkspace?: boolean;
    taskId: string;
    taskMode: McpTaskMode;
    outputBranch?: string | null;
  } | null;
  overrides?: AgentSessionOverrides;
  existingMcpToken?: string | null;
  /**
   * Deliver SAM's own tools through the token-less Instant internal address
   * (`http://sam-tools.internal/s/<agentSessionId>/mcp`) instead of the direct token-bearing
   * entry, so the coding agent in a Cloudflare container never holds the SAM tools token. The
   * caller decides this (it knows the runtime, the kill switch, and the agent capability) and
   * MUST also record the real token to the container's Durable Object via `onInstantSamToolsAuth`
   * so the outbound interception handler can attach it. Only honoured on the generated-token
   * path; a caller that sets this with `existingMcpToken` must record the auth itself.
   */
  samToolsInternalAddress?: boolean;
  onAgentSessionId?: (agentSessionId: string) => Promise<void>;
  onMcpToken?: (mcpToken: string) => Promise<void>;
  /**
   * Record the real SAM tools token for an Instant chat into the container's Durable Object,
   * keyed on `agentSessionId`, so the outbound interception handler attaches it to the
   * token-less internal address. Fires on the generated-token path, before the agent session is
   * created on the node, so the token is in place before the agent can make its first call.
   */
  onInstantSamToolsAuth?: (agentSessionId: string, mcpToken: string) => Promise<void>;
  /** Optional fail-closed gate run immediately before each durable/external mutation. */
  beforeExternalMutation?: () => Promise<void>;
  /** Internal recovery lineage revalidated inside Cloudflare Container requests. */
  sourceTaskGuard?: GuardedNodeAgentMutationOptions['sourceTaskGuard'];
  actor: {
    type: 'system' | 'user';
    id: string | null;
    reasonPrefix: string;
  };
  runPhase?: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
}

export interface SamAwareAgentStartResult {
  agentSessionId: string;
  acpSessionId: string | null;
  mcpToken: string;
  agentStarted: boolean;
  /**
   * Whether `visibleInitialPrompt` reached the agent. False only when a snapshot restore resumed
   * the saved agent session (LoadSession): that session never receives it, so a caller with nothing
   * queued must deliver the wake's first prompt itself (`services/restored-session-prompt.ts`).
   */
  initialPromptSent: boolean;
  /**
   * Outcome of the snapshot restore this start ran, if any. `degraded` covers every restore
   * failure the VM agent reports (HOME, WIP or git, not only the agent context) and a
   * transcript-only sleep fallback that had no files to restore, so only
   * `restored` proves the replacement holds the snapshot's files.
   */
  snapshotRestore?: 'restored' | 'degraded';
}

/**
 * Create the agent session row, or reset it for a retried start, together with the runtime
 * contract it runs under: one write instead of an existence read, a write and a contract
 * update. A retry keeps the profile and skill unless this start names them. Exported for
 * `tests/unit/services/agent-session-row-upsert.test.ts`.
 */
export async function ensureAgentSessionRow(
  db: Db,
  input: SamAwareAgentStartInput,
  agentSessionId: string,
  runtimeContractJson: string
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .insert(schema.agentSessions)
    .values({
      id: agentSessionId,
      workspaceId: input.workspaceId,
      userId: input.userId,
      status: 'running',
      label: input.label,
      agentType: input.agentType,
      agentProfileId: input.agentProfileId ?? null,
      skillId: input.skillId ?? null,
      runtimeContractJson,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: schema.agentSessions.id,
      set: {
        status: 'running',
        errorMessage: null,
        ...(input.agentProfileId ? { agentProfileId: input.agentProfileId } : {}),
        ...(input.skillId ? { skillId: input.skillId } : {}),
        runtimeContractJson,
        updatedAt: now,
      },
    });
}

/**
 * What the VM agent's restore (`restoreSessionSnapshot` in
 * `packages/vm-agent/internal/server/session_snapshot_restore.go`) leaves the wake to do:
 * - `restored`: the saved agent session was loaded; do not start a new one.
 * - `degraded`: the files or the agent context could not all come back; start fresh.
 * - `transcript-replay` with `transcript_only_sleep_fallback`: the bounded sleep fallback saved
 *   no recovery point, so there was nothing to restore (`sessionSnapshotRestoreResponse`). The
 *   workspace is the fresh checkout create-workspace provisioned and the agent session is
 *   untouched, so start fresh from the transcript (policy a3780107). The recovery task already
 *   carries the transcript-only wake prompt (`sessionRecoveryInitialPrompt`).
 * Anything else fails the wake. That includes `transcript-replay` for a snapshot that vanished
 * after the wake claimed it (`snapshot_missing_or_unavailable`), which this does not cover.
 */
function snapshotRestoreOutcome(restored: unknown): 'restored' | FreshStart['reason'] {
  const restoreRecord = maybeJsonRecord(restored);
  const status = restoreRecord?.status;
  if (status === 'restored') return 'restored';
  if (status === 'degraded') return 'degraded_restore';
  const reason = restoreRecord?.reason;
  if (status === 'transcript-replay' && reason === TRANSCRIPT_ONLY_SLEEP_FALLBACK_REASON) {
    return 'transcript_only';
  }
  const detail = typeof reason === 'string' && reason ? `: ${reason.slice(0, 80)}` : '';
  throw new Error(`Strict session restore failed (${String(status ?? 'unknown')}${detail})`);
}

/** A promise whose rejection is held until `value()` is awaited, so starting it early is safe. */
function settled<T>(promise: Promise<T>): { value: () => Promise<T> } {
  const outcome = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
  return {
    value: async () => {
      const result = await outcome;
      if (!result.ok) throw result.error;
      return result.value;
    },
  };
}

export async function startSamAwareAgentSession(
  db: Db,
  env: Env,
  input: SamAwareAgentStartInput
): Promise<SamAwareAgentStartResult> {
  const savedRow = input.agentSessionId
    ? await db
        .select({ runtimeContractJson: schema.agentSessions.runtimeContractJson })
        .from(schema.agentSessions)
        .where(
          and(
            eq(schema.agentSessions.id, input.agentSessionId),
            eq(schema.agentSessions.userId, input.userId),
            eq(schema.agentSessions.workspaceId, input.workspaceId)
          )
        )
        .get()
    : null;
  const savedContract = input.restoreSnapshotChatSessionId
    ? await loadSnapshotRuntimeContract(
        db,
        input.projectId,
        input.userId,
        input.restoreSnapshotChatSessionId
      )
    : parseSessionRuntimeContract(savedRow?.runtimeContractJson);
  const contract =
    savedContract ??
    (await resolveSessionRuntimeContract(db, env, {
      ...input,
      // Historical sessions lack proof of their original permission mode. Never silently grant bypass.
      overrides: input.restoreSnapshotChatSessionId
        ? { ...input.overrides, permissionMode: 'default' }
        : input.overrides,
    }));
  if (contract.taskContext && contract.taskContext.projectId !== input.projectId)
    throw new Error('Session runtime contract project mismatch');
  if (
    contract.taskContext &&
    input.taskContext &&
    contract.taskContext.taskId !== input.taskContext.taskId
  ) {
    throw new Error('Session runtime contract task identity mismatch');
  }
  input = {
    ...input,
    agentType: contract.agentType,
    overrides: contract,
    promptKind: contract.promptKind,
    taskContext: contract.taskContext ? { ...input.taskContext, ...contract.taskContext } : null,
  };
  const agentSessionId = input.agentSessionId || ulid();
  const generatedMcpToken = !input.existingMcpToken;
  const mcpToken = input.existingMcpToken || generateMcpToken();
  let mcpTokenHandedOff = false;
  const guardedMutationOptions =
    input.sourceTaskGuard || input.beforeExternalMutation
      ? {
          sourceTaskGuard: input.sourceTaskGuard,
          beforeExternalMutation: input.beforeExternalMutation,
        }
      : undefined;

  // Reads the phases below need, started now so they overlap the first write. Neither is a
  // mutation, so neither needs the recovery-authority check that guards each phase. The
  // catch keeps a failure unobserved until the phase that awaits it.
  const workspaceGenerationRead = generatedMcpToken
    ? settled(
        db
          .select({ callbackGeneration: schema.workspaces.callbackGeneration })
          .from(schema.workspaces)
          .where(eq(schema.workspaces.id, input.workspaceId))
          .get()
      )
    : null;
  // Resolved once and reused by both the create and start calls below. This is the single
  // injection point shared by BOTH runtimes — the VM path (task-runner/agent-session-step)
  // and the cf-container Instant path (instant-session.ts) both funnel through here, so a
  // change made once applies to both (rule 61).
  // Wrapped so a synchronous throw (a missing encryption key) surfaces where the value is
  // awaited, inside the try below, and the session row is marked failed as before.
  // An Instant (cf-container) chat gets SAM's own entry as a token-less internal address; the
  // real token is recorded to the container DO (onInstantSamToolsAuth) and attached outside the
  // container. Keyed on this exact agentSessionId, which the DO's ownership gate re-checks.
  const samEntryOverride = input.samToolsInternalAddress
    ? buildInstantSamMcpEntry(agentSessionId)
    : undefined;
  const sessionMcpServersRead = settled(
    (async () =>
      buildSessionMcpServers(
        db,
        {
          baseDomain: env.BASE_DOMAIN,
          encryptionKey: getCredentialEncryptionKey(env),
          ...(samEntryOverride ? { samEntryOverride } : {}),
        },
        { userId: input.userId, projectId: input.projectId },
        mcpToken
      ))()
  );

  try {
    await runMaybePhased(input, 'create_agent_session_row', () =>
      ensureAgentSessionRow(db, input, agentSessionId, JSON.stringify(contract))
    );
    await input.onAgentSessionId?.(agentSessionId);

    if (workspaceGenerationRead) {
      // The runtime this session starts on: an MCP token from another generation is refused.
      const workspaceGeneration = await workspaceGenerationRead.value();
      const callbackGeneration = workspaceGeneration?.callbackGeneration ?? null;
      await runMaybePhased(input, 'store_mcp_token', () =>
        storeMcpToken(
          env.KV,
          mcpToken,
          {
            taskId: input.taskContext?.taskId ?? '',
            contextType: input.promptKind,
            taskMode:
              input.taskContext?.taskMode ??
              (input.promptKind === 'conversation' ? 'conversation' : undefined),
            projectId: input.projectId,
            userId: input.userId,
            workspaceId: input.workspaceId,
            chatSessionId: input.chatSessionId ?? undefined,
            agentSessionId,
            callbackGeneration,
            createdAt: new Date().toISOString(),
          },
          env
        )
      );
      if (input.onMcpToken) {
        await input.onMcpToken(mcpToken);
        mcpTokenHandedOff = true;
      }
      // Record the real token to the container DO BEFORE the agent session is created on the
      // node, so the outbound interception handler can attach it the moment the agent makes its
      // first SAM tools call. If this is skipped (not an Instant internal-address start) the
      // callback is simply absent.
      if (input.samToolsInternalAddress && input.onInstantSamToolsAuth) {
        await input.onInstantSamToolsAuth(agentSessionId, mcpToken);
      }
    }

    const sessionMcpServers = await sessionMcpServersRead.value();

    await runMaybePhased(
      input,
      'create_vm_agent_session',
      () => {
        const args = [
          input.nodeId,
          input.workspaceId,
          agentSessionId,
          input.label,
          env,
          input.userId,
          input.chatSessionId ?? undefined,
          input.projectId,
          sessionMcpServers,
        ] as const;
        return guardedMutationOptions
          ? createAgentSessionOnNode(...args, guardedMutationOptions)
          : createAgentSessionOnNode(...args);
      },
      { calleeGuards: true }
    );

    let acpSessionId = await createAcpSessionWithLogging(env, input, agentSessionId);

    let shouldStartFreshSession = true;
    let freshStart: FreshStart | null = null;
    const restoreSnapshotChatSessionId = input.restoreSnapshotChatSessionId;
    if (restoreSnapshotChatSessionId) {
      const restored = await runMaybePhased(input, 'restore_acp_session', () => {
        const args = [
          input.nodeId,
          input.workspaceId,
          agentSessionId,
          env,
          input.userId,
          {
            chatSessionId: restoreSnapshotChatSessionId,
            runtime: 'vm',
            agentType: input.agentType,
            runtimeContract: contract,
          },
        ] as const;
        return guardedMutationOptions
          ? restoreAgentSessionOnNode(...args, guardedMutationOptions)
          : restoreAgentSessionOnNode(...args);
      });
      const restoreOutcome = snapshotRestoreOutcome(restored);
      shouldStartFreshSession = restoreOutcome !== 'restored';
      if (restoreOutcome === 'transcript_only') {
        freshStart = { reason: restoreOutcome };
      } else if (restoreOutcome === 'degraded_restore') {
        // Before the fresh agent starts: only its next sleep can replace the save.
        freshStart = {
          reason: restoreOutcome,
          report: await runMaybePhased(input, 'keep_save_after_failed_restore', () =>
            keepSaveAfterFailedRestore(
              db,
              env,
              {
                chatSessionId: restoreSnapshotChatSessionId,
                projectId: input.projectId,
                userId: input.userId,
              },
              parseRestoredParts(restored)
            )
          ),
        };
      }
      if (freshStart) {
        const start = freshStart;
        log.warn('agent_session_bootstrap.snapshot_restore_degraded_starting_fresh', {
          projectId: input.projectId,
          chatSessionId: input.chatSessionId,
          restoreSnapshotChatSessionId,
          workspaceId: input.workspaceId,
          agentSessionId,
          restoreOutcome,
          savedFiles: start.reason === 'degraded_restore' ? start.report.kind : 'nothing_saved',
        });
        if (!acpSessionId) {
          acpSessionId = await createAcpSessionWithLogging(env, input, agentSessionId);
        }
        if (acpSessionId) {
          acpSessionId = await prepareAcpSessionForFreshStart(env, input, agentSessionId, start);
        } else {
          // ACP bookkeeping failed (logged); the chat must still learn what was not restored.
          await runMaybePhased(input, 'persist_fresh_start_notice', () =>
            persistFreshStartNotice(env, input, agentSessionId, start)
          );
        }
      }
    }

    if (shouldStartFreshSession) {
      // A person's queued message that caused this wake is the fresh agent's first prompt, so it
      // is answered once (`fresh-start-queued-prompt.ts`).
      const queuedChatSessionId = input.chatSessionId ?? restoreSnapshotChatSessionId;
      const queuedPrompt =
        freshStart && queuedChatSessionId
          ? await runMaybePhased(input, 'resolve_fresh_start_queued_prompt', () =>
              resolveFreshStartQueuedPrompt(
                env,
                {
                  nodeId: input.nodeId,
                  workspaceId: input.workspaceId,
                  projectId: input.projectId,
                  userId: input.userId,
                  chatSessionId: queuedChatSessionId,
                  recoveryPrompt: input.visibleInitialPrompt,
                },
                guardedMutationOptions
              )
            )
          : null;
      const injectedInstructions = [
        buildSamBootstrapInstructions({ contextType: input.promptKind }),
        queuedPrompt?.recoveryInstructions,
        input.historicalContext,
        freshStart?.reason === 'degraded_restore'
          ? failedRestoreAgentInstructions(freshStart.report)
          : null,
      ]
        .filter(Boolean)
        .join('\n\n');
      await runMaybePhased(
        input,
        'start_acp_session',
        () => {
          const args = [
            input.nodeId,
            input.workspaceId,
            agentSessionId,
            input.agentType,
            queuedPrompt?.prompt ?? input.visibleInitialPrompt,
            env,
            input.userId,
            sessionMcpServers,
            input.overrides,
            input.taskContext
              ? {
                  projectId: input.projectId,
                  taskId: input.taskContext.taskId,
                  freshWorkspace:
                    input.taskContext.freshWorkspace === true &&
                    !input.restoreSnapshotChatSessionId,
                  taskMode: input.taskContext.taskMode,
                }
              : undefined,
            injectedInstructions,
            guardedMutationOptions,
            contract.acpInteractions,
          ] as const;
          return queuedPrompt
            ? startAgentSessionOnNode(...args, {
                deliveryId: queuedPrompt.deliveryId,
                messageId: queuedPrompt.messageId,
              })
            : startAgentSessionOnNode(...args);
        },
        { calleeGuards: true }
      );
    }

    const runningAcpSessionId = acpSessionId;
    if (runningAcpSessionId) {
      await transitionAcpSessionToRunning(
        env,
        input,
        runningAcpSessionId,
        agentSessionId,
        // A resumed agent whose ACP session then fails gets the fresh-start repair too. Its files
        // are back; only the agent's own session is lost.
        freshStart ??
          (restoreSnapshotChatSessionId
            ? { reason: 'degraded_restore', report: { kind: 'files_restored', generation: null } }
            : null)
      );
    }
    if (restoreSnapshotChatSessionId) {
      await runMaybePhased(input, 'reset_agent_session_row_after_snapshot_restore', () =>
        ensureAgentSessionRow(db, input, agentSessionId, JSON.stringify(contract))
      );
    }

    return {
      agentSessionId,
      acpSessionId,
      mcpToken,
      agentStarted: true,
      initialPromptSent: shouldStartFreshSession,
      ...(restoreSnapshotChatSessionId
        ? { snapshotRestore: shouldStartFreshSession ? 'degraded' : 'restored' }
        : {}),
    };
  } catch (err) {
    // Once persisted by the caller, the token belongs to its retry lifecycle.
    if (generatedMcpToken && !mcpTokenHandedOff) {
      await revokeMcpToken(env.KV, mcpToken).catch(() => {});
    }
    await db
      .update(schema.agentSessions)
      .set({
        status: 'error',
        errorMessage: err instanceof Error ? err.message : 'Failed to start agent session',
        updatedAt: new Date().toISOString(),
      })
      .where(eq(schema.agentSessions.id, agentSessionId))
      .catch(() => {});
    throw err;
  }
}
