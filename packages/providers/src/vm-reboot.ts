import type { ProviderRequestContext } from './types';

/** Exact ownership proof supplied by an authorized caller, revalidated before dispatch. */
export interface VmRebootTarget {
  id: string;
  location: string;
  /** Immutable account/project scope resolved through the pinned provisioning credential. */
  providerScope: string;
  labels: Record<string, string>;
}

/** Provider-owned operation locator. Store verbatim; never infer recovery from acceptance. */
export type VmRebootTicket = string;
export type VmRebootStatus =
  | { state: 'pending' }
  | { state: 'complete'; startedAt: string }
  | { state: 'failed'; message: string };

/** Optional capability. Missing methods mean unsupported; never emulate with stop/start. */
export interface ProviderVmRebootRequests {
  /** Abrupt reset. One POST, no retries. A lost response means unknown, never safe to resend. */
  requestVMReboot?(
    target: VmRebootTarget,
    requestId: string,
    context?: ProviderRequestContext
  ): Promise<{ state: 'accepted'; ticket: VmRebootTicket }>;
  getVMRebootStatus?(
    ticket: VmRebootTicket,
    context?: ProviderRequestContext
  ): Promise<VmRebootStatus>;
}
