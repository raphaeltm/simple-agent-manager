/**
 * A wake that cannot resume the saved agent starts a fresh one (idea 01MB1T41694KACJRHEJ6ZA4E5B).
 *
 * The start needs a first prompt. It used to be the wake's recovery text ("answer the latest
 * queued follow-up message") while the person's queued message was then delivered as well, so the
 * agent answered it twice. When a person's message is queued, it is now the start's prompt and the
 * recovery text goes with it as instructions. The start carries the message's own delivery id, so
 * the VM agent records it as handed to that turn, and the delivery runner's later submit of the
 * same message is answered as a duplicate (`queuedPrompt` in the VM agent's start handler). That
 * VM receipt is the one record of "this message was handed to a turn"; nothing here writes.
 *
 * A VM agent that predates `queuedPromptStart` would refuse that later submit as a conflict, so
 * such an agent keeps the previous start.
 */
import * as v from 'valibot';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { type GuardedNodeAgentMutationOptions, nodeAgentRequest } from './node-agent';
import * as projectDataService from './project-data';
import { sessionRecoveryInstructionsForQueuedMessage } from './session-sleep-fallback-messages';

export interface FreshStartQueuedPrompt {
  deliveryId: string;
  messageId: string;
  /** The person's message, sent as the start's prompt. */
  prompt: string;
  /** The wake's recovery text, rewritten to name this prompt as the message to answer. */
  recoveryInstructions: string;
}

const QueuedPromptStartCapability = v.object({ queuedPromptStart: v.literal(true) });

/** Whether this VM agent records a start that carries a queued delivery (`queuedPrompt`). */
export function supportsQueuedPromptStart(capabilities: unknown): boolean {
  return v.is(QueuedPromptStartCapability, capabilities);
}

/** The person's message waiting at the head of the chat's queue, as a fresh start would send it. */
export async function loadFreshStartQueuedPrompt(
  env: Env,
  projectId: string,
  chatSessionId: string,
  recoveryPrompt: string
): Promise<FreshStartQueuedPrompt | null> {
  const queued = await projectDataService.getFreshStartQueuedPrompt(env, projectId, chatSessionId);
  if (!queued) return null;
  return {
    deliveryId: queued.id,
    messageId: queued.promptMessageId,
    prompt: queued.content,
    recoveryInstructions: sessionRecoveryInstructionsForQueuedMessage(recoveryPrompt),
  };
}

export interface FreshStartQueuedPromptInput {
  nodeId: string;
  workspaceId: string;
  projectId: string;
  userId: string;
  chatSessionId: string;
  /** The wake prompt the start would otherwise send. */
  recoveryPrompt: string;
}

/** A VM wake's fresh start: the queued message, if one waits and this agent supports it. */
export async function resolveFreshStartQueuedPrompt(
  env: Env,
  input: FreshStartQueuedPromptInput,
  options?: GuardedNodeAgentMutationOptions
): Promise<FreshStartQueuedPrompt | null> {
  const queued = await loadFreshStartQueuedPrompt(
    env,
    input.projectId,
    input.chatSessionId,
    input.recoveryPrompt
  );
  if (!queued) return null;
  const capabilities = await nodeAgentRequest(
    input.nodeId,
    env,
    `/workspaces/${input.workspaceId}/agent-capabilities`,
    {
      method: 'GET',
      userId: input.userId,
      workspaceId: input.workspaceId,
      sourceTaskGuard: options?.sourceTaskGuard,
      recoverContainerOnTimeout: false,
      noWakeContainer: true,
    }
  ).catch(() => null);
  if (!supportsQueuedPromptStart(capabilities)) {
    log.info('fresh_start_queued_prompt.agent_unsupported', {
      projectId: input.projectId,
      chatSessionId: input.chatSessionId,
      nodeId: input.nodeId,
      deliveryId: queued.deliveryId,
    });
    return null;
  }
  return queued;
}
