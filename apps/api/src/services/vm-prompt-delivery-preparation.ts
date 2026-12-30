import type { VmPromptDeliveryAdapterInput } from '@simple-agent-manager/project-data';
import type { VmPromptDeliveryCapabilities } from '@simple-agent-manager/shared';

import type { PromptDeliveryResult } from '../durable-objects/project-data/prompt-delivery';
import type { Env } from '../env';
import { transferPromptAttachments } from './prompt-attachments';
import { runSideEffectGuard } from './vm-prompt-delivery-runtime-queries';
import type { VmPromptDeliveryTarget } from './vm-prompt-delivery-target';

/** File preparation has its own transport budget and never submits a prompt. */
export async function transferPreparedPromptAttachments(
  env: Env,
  input: VmPromptDeliveryAdapterInput,
  target: VmPromptDeliveryTarget,
  capabilities: VmPromptDeliveryCapabilities
): Promise<void> {
  const changed = () =>
    new PromptDeliveryGuardError({
      kind: 'retry',
      reason: 'not_ready',
      error: 'Prompt delivery attempt changed during file preparation',
      runtimeIdentity: target.runtimeIdentity,
      capabilities,
    });
  await transferPromptAttachments(
    env,
    input.claim,
    target,
    async () => {
      const denied = await runSideEffectGuard(input);
      if (denied) throw new PromptDeliveryGuardError(denied);
      if (input.beforeAttachmentTransfer && !input.beforeAttachmentTransfer()) throw changed();
    },
    () => {
      if (input.afterAttachmentTransfer && !input.afterAttachmentTransfer()) throw changed();
    }
  );
}

/** Only preparation belongs here: the callback must never submit a prompt. */
export async function prepareVmPromptDelivery<T>(
  timeoutMs: number,
  prepare: () => Promise<T>
): Promise<T | PromptDeliveryResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      prepare(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Target preparation deadline elapsed')),
          timeoutMs
        );
      }),
    ]);
  } catch (error) {
    // Target lookup/recovery may finish later, but it cannot continue into a
    // prompt send. Keep the durable claim retryable while that work converges.
    return {
      kind: 'retry',
      reason: 'not_ready',
      error: `Prompt target preparation failed: ${error instanceof Error ? error.message : String(error)}`,
      runtimeIdentity: null,
      capabilities: null,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Synchronous so no await can separate the durable claim fence from submission. */
export function checkpointVmPromptSubmission(
  beforeSubmit: ((capabilities: VmPromptDeliveryCapabilities) => boolean) | undefined,
  capabilities: VmPromptDeliveryCapabilities
): PromptDeliveryResult | null {
  try {
    if (beforeSubmit && !beforeSubmit(capabilities)) {
      return {
        kind: 'retry',
        reason: 'not_ready',
        error: 'Prompt delivery attempt changed during preparation',
        runtimeIdentity: null,
        capabilities: null,
      };
    }
  } catch (error) {
    // This failure is before sendPromptToAgentOnNode: no prompt was submitted.
    return {
      kind: 'retry',
      reason: 'not_ready',
      error: `Prompt submission checkpoint failed: ${error instanceof Error ? error.message : String(error)}`,
      runtimeIdentity: null,
      capabilities: null,
    };
  }
  return null;
}

/** Carries a definite pre-send denial through the node transport callback. */
export class PromptDeliveryGuardError extends Error {
  constructor(readonly result: PromptDeliveryResult) {
    super('Prompt delivery authority changed before transport');
  }
}
