/**
 * Reads a VM's HTTP 409 answer to a versioned prompt submit (`packages/vm-agent`
 * `handleVersionedPromptDelivery`; shared fixture `tests/fixtures/durable-execution-protocol-v1.json`).
 * Extracted from the adapter to respect `.claude/rules/18-file-size-limits.md`.
 */
import * as v from 'valibot';

import { NodeAgentHttpError } from './node-agent';
import {
  SubmitResponseSchema,
  VM_TURN_NOT_SAVED_REASON,
} from './vm-prompt-delivery-adapter-schemas';
import { httpStatus } from './vm-prompt-delivery-runtime-queries';

/**
 * What a 409 for this exact delivery means:
 * - `turn_not_saved`: the VM could not put the turn on record and took nothing; no turn is running.
 * - `busy`: the agent is working on another prompt.
 * - `delivery_conflict`: the delivery id already belongs to a different prompt.
 */
export type VmSubmitConflict = 'turn_not_saved' | 'busy' | 'delivery_conflict';

/** The delivery the 409 must name; an answer about anything else is not ours to classify. */
export interface ExpectedSubmitIdentity {
  agentSessionId: string;
  deliveryId: string;
  runtimeIdentity: string;
}

export function classifyVmSubmitConflict(
  error: unknown,
  expected: ExpectedSubmitIdentity
): VmSubmitConflict | null {
  if (httpStatus(error) !== 409 || !(error instanceof NodeAgentHttpError)) return null;
  let conflict: v.InferOutput<typeof SubmitResponseSchema>;
  try {
    conflict = v.parse(SubmitResponseSchema, JSON.parse(error.responseBody));
  } catch {
    return null;
  }
  if (
    conflict.sessionId !== expected.agentSessionId ||
    conflict.receipt.deliveryId !== expected.deliveryId ||
    conflict.receipt.runtimeIdentity !== expected.runtimeIdentity
  ) {
    return null;
  }
  if (conflict.status === 'conflict') return 'delivery_conflict';
  if (conflict.status !== 'not_ready') return null;
  return conflict.reason === VM_TURN_NOT_SAVED_REASON ? 'turn_not_saved' : 'busy';
}
