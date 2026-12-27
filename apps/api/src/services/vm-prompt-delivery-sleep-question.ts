import type { PromptDeliverySource } from '@simple-agent-manager/shared';

import type { PromptDeliveryResult } from '../durable-objects/project-data/prompt-delivery';
import type { Env } from '../env';
import { isSleepQuestionOpen } from './session-sleep-question-record';

/** A question about going to sleep is only for an agent that is still awake. */
export function mayWakeChat(sourceKind: PromptDeliverySource): boolean {
  return sourceKind !== 'sleep_question';
}

/** Refuses a question that a person's message or a finished sleep has overtaken in the queue. */
export async function refuseOutdatedSleepQuestion(
  env: Env,
  message: { sourceKind: PromptDeliverySource; targetSessionId: string }
): Promise<PromptDeliveryResult | null> {
  if (message.sourceKind !== 'sleep_question') return null;
  if (await isSleepQuestionOpen(env, message.targetSessionId)) return null;
  return {
    kind: 'failed',
    reason: 'terminal_target',
    error: 'The question about going to sleep is no longer open',
    runtimeIdentity: null,
    capabilities: null,
  };
}
