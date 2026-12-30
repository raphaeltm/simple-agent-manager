/**
 * Wire schemas for the VM prompt delivery adapter's HTTP contract
 * (`packages/vm-agent` prompt-delivery endpoints, protocol version 1).
 * Extracted from the adapter to respect `.claude/rules/18-file-size-limits.md`.
 */
import {
  VM_STEER_RECEIPT_STATES,
  type VmPromptDeliveryCapabilities,
  type VmPromptDeliveryReceipt,
  type VmPromptDeliveryResponse,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

export const RuntimeIdentitySchema = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256));

export const CapabilitiesSchema = v.object({
  protocolVersion: v.number(),
  runtimeIdentity: RuntimeIdentitySchema,
  promptReceipts: v.object({
    supported: v.boolean(),
    lookup: v.boolean(),
    states: v.array(v.picklist(['accepted', 'in_flight', 'completed', 'not_found', 'ambiguous'])),
  }),
  interactions: v.optional(
    v.object({
      supported: v.boolean(),
      version: v.number(),
      answerEndpoint: v.boolean(),
      permissionBridge: v.optional(v.boolean(), false),
      formBridge: v.optional(v.boolean(), false),
      urlBridge: v.optional(v.boolean(), false),
    })
  ),
  checkpointRollover: v.object({
    supported: v.boolean(),
    automatic: v.boolean(),
    states: v.array(v.string()),
    defaultGraceMs: v.number(),
    maxGraceMs: v.number(),
    operationTimeoutMs: v.number(),
  }),
  // Absent on VM agents that predate live steering; they get the queued fallback.
  steering: v.optional(
    v.object({
      supported: v.boolean(),
      interruptionSafe: v.optional(v.boolean()),
      version: v.number(),
      lookup: v.boolean(),
      states: v.array(v.picklist(VM_STEER_RECEIPT_STATES)),
    })
  ),
});

export const SteerReceiptSchema = v.object({
  deliveryId: v.string(),
  state: v.picklist(VM_STEER_RECEIPT_STATES),
  reason: v.optional(v.string()),
  runtimeIdentity: RuntimeIdentitySchema,
  promptEpoch: v.optional(v.nullable(v.number()), null),
  acceptedAt: v.nullable(v.number()),
  completedAt: v.nullable(v.number()),
});

export const SteerResponseSchema = v.object({
  status: v.picklist([...VM_STEER_RECEIPT_STATES, 'conflict']),
  sessionId: v.string(),
  receipt: SteerReceiptSchema,
});

export const ReceiptSchema = v.object({
  deliveryId: v.string(),
  state: v.picklist(['accepted', 'in_flight', 'completed', 'not_found', 'ambiguous']),
  runtimeIdentity: RuntimeIdentitySchema,
  acceptedAt: v.nullable(v.number()),
  completedAt: v.nullable(v.number()),
});

/**
 * A VM receipt still `accepted` was never claimed, and the VM claims a delivery immediately before
 * its agent runs it (`ClaimPromptDelivery`). The prompt therefore never ran on any runtime, which is
 * also why the receipt has no runtime identity yet. Sending it again is safe: whichever send claims
 * the receipt first runs it, once.
 */
export const UnclaimedReceiptSchema = v.object({
  deliveryId: v.string(),
  state: v.literal('accepted'),
  completedAt: v.null(),
});

export const SubmitResponseSchema = v.object({
  status: v.picklist(['accepted', 'duplicate', 'not_ready', 'conflict']),
  sessionId: v.string(),
  receipt: ReceiptSchema,
  reason: v.optional(v.string()),
});

/**
 * The `reason` of a VM `not_ready` that refused a prompt because its turn could not be put on
 * record (`turnNotSavedReason` in `packages/vm-agent/internal/server/agent_prompt_delivery.go`).
 * No turn is running, so it is not a busy agent: nothing is stopped and the retry keeps its backoff.
 */
export const VM_TURN_NOT_SAVED_REASON = 'turn_not_saved';

export type ParsedCapabilities = VmPromptDeliveryCapabilities;
export type ParsedReceipt = VmPromptDeliveryReceipt;
export type ParsedSubmitResponse = VmPromptDeliveryResponse;
